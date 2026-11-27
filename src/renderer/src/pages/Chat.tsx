import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { stopChatAfterStart } from '../chat-lifecycle'
import { errorMessage, useApp } from '../context'
import { Icon } from '../components/Icons'
import { Spinner } from '../components/Feedback'
import { SkinAvatar } from '../components/SkinAvatar'
import { settleChatSend } from './chatSendScope'
import type { ChatMessage, Friend } from '@shared/types'

type Connection = 'connecting' | 'connected' | 'disconnected'

const MAX_MESSAGE = 800
// Mirrors the Worker's history page size.
const HISTORY_PAGE = 40
const EMPTY_MESSAGES: ChatMessage[] = []

function dayKey(timestamp: number): string {
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
}

// Local-day keys are cheap (no Intl). Resolve them per render so the memo below
// only rebuilds when the thread changes or the local day rolls over.
function dayBounds(): { today: string; yesterday: string } {
  const now = new Date()
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  return { today: dayKey(now.getTime()), yesterday: dayKey(yesterday.getTime()) }
}

function dayLabel(timestamp: number, today: string, yesterday: string): string {
  const key = dayKey(timestamp)
  if (key === today) return 'Today'
  if (key === yesterday) return 'Yesterday'
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function clock(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

function shortStamp(timestamp: number): string {
  if (!timestamp) return ''
  if (dayKey(timestamp) === dayKey(Date.now())) return clock(timestamp)
  const date = new Date(timestamp)
  const now = new Date()
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  }
  return date.toLocaleDateString(undefined, { year: '2-digit', month: 'short', day: 'numeric' })
}

type ComposerProps = {
  friendCode: string
  friendName: string
  onSend: (friendCode: string, text: string) => Promise<boolean>
  onTyping: (friendCode: string) => void
}

// Keyed by friend code: switching threads remounts the composer, clearing the
// draft. Draft and sending state stay here so typing never re-renders the thread.
const ChatComposer = memo(function ChatComposer({
  friendCode,
  friendName,
  onSend,
  onTyping
}: ComposerProps): JSX.Element {
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const lastTypingSent = useRef(0)

  const submit = async (): Promise<void> => {
    const snapshot = draft
    if (!snapshot.trim() || sending) return
    setSending(true)
    try {
      if (!(await onSend(friendCode, snapshot))) return
      // Do not erase text typed while the request was in flight.
      setDraft((current) => (current === snapshot ? '' : current))
      lastTypingSent.current = 0
    } finally {
      setSending(false)
    }
  }

  const change = (value: string): void => {
    setDraft(value.slice(0, MAX_MESSAGE))
    if (!value.trim()) return
    const now = Date.now()
    if (now - lastTypingSent.current < 2500) return
    lastTypingSent.current = now
    onTyping(friendCode)
  }

  return (
    <>
      <div className="chat-composer">
        <textarea
          value={draft}
          onChange={(event) => change(event.target.value)}
          onKeyDown={(event) => {
            // Enter during IME composition belongs to the input method.
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void submit()
            }
          }}
          placeholder={`Message ${friendName}`}
          aria-label={`Message ${friendName}`}
          rows={1}
          maxLength={MAX_MESSAGE}
        />
        <button
          className="btn btn-primary chat-send"
          onClick={() => void submit()}
          disabled={sending || !draft.trim()}
          aria-label="Send message"
        >
          {sending ? <span className="spinner spinner-sm" /> : <Icon name="arrowUp" size={16} />}
        </button>
      </div>
      <div className="chat-composer-hint">
        <span>Enter to send · Shift + Enter for a new line</span>
        {draft.length > MAX_MESSAGE - 120 && (
          <span>
            {draft.length}/{MAX_MESSAGE}
          </span>
        )}
      </div>
    </>
  )
})

export function ChatPage(): JSX.Element {
  const { api, boot, toast, openAccount, navigate } = useApp()
  const [friends, setFriends] = useState<Friend[]>([])
  const [friendsLoading, setFriendsLoading] = useState(true)
  const [friendsError, setFriendsError] = useState<string | null>(null)
  const [friendsNonce, setFriendsNonce] = useState(0)
  const [selected, setSelected] = useState<string | null>(null)
  const [threads, setThreads] = useState<Record<string, ChatMessage[]>>({})
  const [unread, setUnread] = useState<Record<string, number>>({})
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [connection, setConnection] = useState<Connection>('disconnected')
  const [reconnecting, setReconnecting] = useState(false)
  const [typing, setTyping] = useState<{ from: string; name: string } | null>(null)
  const [filter, setFilter] = useState('')

  const selectedRef = useRef<string | null>(null)
  const loadedRef = useRef<Set<string>>(new Set())
  const reconnectSeq = useRef(0)
  const seenRef = useRef<Set<string>>(new Set())
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickRef = useRef(true)
  const typingTimer = useRef<number | null>(null)
  const historySeq = useRef(0)
  const accountRef = useRef<string | null>(null)
  const chatGeneration = useRef(0)

  const active = boot.accounts.find((account) => account.id === boot.activeAccountId)
  const myCode = active?.friendCode ?? null
  // Update ownership before paint so a send reply that resolves between the
  // account-switch commit and the passive reset below cannot be applied.
  useLayoutEffect(() => {
    accountRef.current = myCode
  }, [myCode])
  const friendByCode = useMemo(() => {
    const map = new Map<string, Friend>()
    for (const friend of friends) map.set(friend.code, friend)
    return map
  }, [friends])

  const selectedFriend = selected ? friendByCode.get(selected) : undefined
  const messages = selected ? (threads[selected] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES

  const appendMessage = useCallback((message: ChatMessage, mine: boolean) => {
    // The sender's own socket echoes their message back, so the id check has
    // to happen before any state change (including unread counts).
    if (seenRef.current.has(message.id)) return
    seenRef.current.add(message.id)
    const peer = mine ? message.to : message.from
    setThreads((current) => {
      const list = current[peer] ?? []
      return { ...current, [peer]: [...list, message].sort((a, b) => a.createdAt - b.createdAt) }
    })
    if (!mine && selectedRef.current !== peer) {
      setUnread((current) => ({ ...current, [peer]: (current[peer] ?? 0) + 1 }))
    }
  }, [])

  const sendMessage = useCallback(
    async (friendCode: string, snapshot: string): Promise<boolean> => {
      try {
        const message = await settleChatSend(
          api.chatSend(friendCode, snapshot.trim()),
          () => accountRef.current
        )
        // The account changed while the send was in flight; this reply belongs
        // to the old account and must not touch the new account's threads.
        if (!message) return false
        stickRef.current = true
        appendMessage(message, true)
        return true
      } catch (error) {
        toast(errorMessage(error), 'error')
        return false
      }
    },
    [api, toast, appendMessage]
  )

  const notifyTyping = useCallback(
    (friendCode: string): void => {
      void api.chatTyping(friendCode)
    },
    [api]
  )

  const loadHistory = useCallback(
    async (friendCode: string, force = false): Promise<void> => {
      if (!force && loadedRef.current.has(friendCode)) return
      const seq = ++historySeq.current
      setHistoryLoading(true)
      setHistoryError(null)
      try {
        const history = await api.chatHistory(friendCode)
        if (seq !== historySeq.current) return
        loadedRef.current.add(friendCode)
        for (const item of history) seenRef.current.add(item.id)
        setThreads((current) => {
          const existing = current[friendCode] ?? []
          const ids = new Set(history.map((item) => item.id))
          // Keep live messages that arrived while history was loading.
          const merged = [...history, ...existing.filter((item) => !ids.has(item.id))]
          merged.sort((a, b) => a.createdAt - b.createdAt)
          return { ...current, [friendCode]: merged }
        })
      } catch (error) {
        if (seq === historySeq.current) setHistoryError(errorMessage(error))
      } finally {
        if (seq === historySeq.current) setHistoryLoading(false)
      }
    },
    [api]
  )

  // Load the friend list for this account.
  useEffect(() => {
    let cancelled = false
    setFriends([])
    setThreads({})
    setUnread({})
    setHistoryError(null)
    setFriendsError(null)
    setSelected(null)
    selectedRef.current = null
    loadedRef.current = new Set()
    seenRef.current = new Set()
    historySeq.current += 1
    if (!myCode) {
      setFriendsLoading(false)
      return
    }
    setFriendsLoading(true)
    void api
      .friendsList()
      .then((list) => {
        if (cancelled) return
        setFriends(list)
        setFriendsError(null)
      })
      .catch((error) => {
        if (cancelled) return
        setFriendsError(errorMessage(error))
        toast(errorMessage(error), 'error')
      })
      .finally(() => {
        if (!cancelled) setFriendsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [api, myCode, toast, friendsNonce])

  // Connect while the Chat page is open; disconnect on leave.
  useEffect(() => {
    if (!myCode) return
    const generation = ++chatGeneration.current
    const offMessage = api.onChatMessage((message) => {
      appendMessage(message, message.from === myCode)
    })
    const offTyping = api.onChatTyping((update) => {
      if (!update?.from) return
      setTyping({ from: update.from, name: update.fromName || update.from })
      if (typingTimer.current) window.clearTimeout(typingTimer.current)
      typingTimer.current = window.setTimeout(() => setTyping(null), 3200)
    })
    const offState = api.onChatState((state) => {
      setConnection(state)
      if (state !== 'connected') return
      // Messages broadcast while the socket was down stay in KV. Reload the
      // open thread and let other threads refresh when they are next opened.
      loadedRef.current.clear()
      const openFriend = selectedRef.current
      if (openFriend) void loadHistory(openFriend, true)
    })
    const starting = api.chatStart()
    void starting.catch((error) => {
      if (generation !== chatGeneration.current) return
      setConnection('disconnected')
      toast(errorMessage(error), 'error')
    })
    return () => {
      reconnectSeq.current += 1
      offMessage()
      offTyping()
      offState()
      if (typingTimer.current) window.clearTimeout(typingTimer.current)
      typingTimer.current = null
      void api.chatStop()
      setConnection('disconnected')
      // chat_start awaits account registration before opening the socket. If
      // this page closes first, stop again once that start settles; a newer
      // effect (account switch) owns chat and must not be stopped.
      stopChatAfterStart(starting, () => generation === chatGeneration.current, () => void api.chatStop())
    }
  }, [api, myCode, appendMessage, loadHistory, toast])

  const chooseFriend = (friendCode: string): void => {
    if (selectedRef.current === friendCode) return
    selectedRef.current = friendCode
    setSelected(friendCode)
    setUnread((current) => {
      if (!current[friendCode]) return current
      const next = { ...current }
      delete next[friendCode]
      return next
    })
    setTyping(null)
    setHistoryError(null)
    // The keyed composer remounts, so a half-written draft is never carried over.
    stickRef.current = true
    void loadHistory(friendCode)
  }

  // Jump to the newest message when opening a thread or receiving while pinned.
  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    if (!stickRef.current) return
    element.scrollTop = element.scrollHeight
  }, [messages.length, selected, typing, historyLoading])

  const onScroll = (): void => {
    const element = scrollRef.current
    if (!element) return
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight
    stickRef.current = distance < 90
  }

  // Bubbles are static once rendered; memoize the formatted model so typing,
  // reconnect and unread updates elsewhere on the page do not rebuild the
  // thread. Formatting (Date + Intl) happens only when the thread or day moves.
  const { today: todayKey, yesterday: yesterdayKey } = dayBounds()
  const renderedMessages = useMemo(() => {
    let previousDay: string | null = null
    return messages.map((message) => {
      const key = dayKey(message.createdAt)
      const newDay = key !== previousDay
      previousDay = key
      return {
        message,
        mine: message.from === myCode,
        day: newDay ? dayLabel(message.createdAt, todayKey, yesterdayKey) : null,
        time: clock(message.createdAt)
      }
    })
  }, [messages, myCode, todayKey, yesterdayKey])

  const orderedFriends = useMemo(() => {
    const lastAt = (code: string): number => {
      const list = threads[code]
      return list?.length ? list[list.length - 1].createdAt : 0
    }
    return [...friends].sort((a, b) => {
      const diff = lastAt(b.code) - lastAt(a.code)
      return diff !== 0 ? diff : a.name.localeCompare(b.name)
    })
  }, [friends, threads])

  const visibleFriends = useMemo(() => {
    const query = filter.trim().toLowerCase()
    if (!query) return orderedFriends
    return orderedFriends.filter(
      (friend) =>
        friend.name.toLowerCase().includes(query) || friend.code.toLowerCase().includes(query)
    )
  }, [filter, orderedFriends])

  const totalUnread = useMemo(
    () => Object.values(unread).reduce((sum, value) => sum + value, 0),
    [unread]
  )

  if (!active || !myCode) {
    return (
      <div className="chat-page">
        <div className="page-head">
          <div>
            <span className="eyebrow">Social</span>
            <h1>Chat</h1>
          </div>
        </div>
        <div className="empty-state">
          <Icon name="message" size={32} />
          <p>
            {!active
              ? 'Sign in with a Microsoft account to chat with your friends.'
              : active.type === 'offline'
                ? 'Chat needs a Microsoft account. Offline accounts can play, but cannot use chat.'
                : 'Your friend code is unavailable. Sign out and back in, then reopen Chat.'}
          </p>
          <button className="btn btn-primary" onClick={openAccount}>
            <Icon name="plus" size={14} /> {active ? 'Open accounts' : 'Add account'}
          </button>
        </div>
      </div>
    )
  }

  const reconnect = async (): Promise<void> => {
    if (reconnecting) return
    const generation = reconnectSeq.current
    const owner = chatGeneration.current
    setReconnecting(true)
    const starting = api.chatStart()
    // If the page/account changed while registration was in flight, stop only
    // when no newer chat owner has taken over.
    stopChatAfterStart(
      starting,
      () => generation !== reconnectSeq.current && owner === chatGeneration.current,
      () => void api.chatStop()
    )
    try {
      await starting
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setReconnecting(false)
    }
  }

  const typingInThread = typing && selected ? typing.from === selected : false

  return (
    <div className="chat-page">
      <div className="page-head">
        <div>
          <span className="eyebrow">Social</span>
          <h1>Chat</h1>
          <p className="page-sub">
            Private messages with your Polaris friends. Messages are stored for 30 days, and the bundled
            mod brings the same chat in-game.
          </p>
        </div>
        <div className="chat-status-group">
          {connection === 'disconnected' && (
            <button
              className="btn btn-ghost"
              onClick={() => void reconnect()}
              disabled={reconnecting}
              aria-busy={reconnecting}
            >
              {reconnecting ? <span className="spinner spinner-sm" /> : <Icon name="refresh" size={13} />}{' '}
              {reconnecting ? 'Reconnecting…' : 'Reconnect'}
            </button>
          )}
          <span className={`chat-status chat-status-${connection}`}>
            <span className="chat-status-dot" />
            {connection === 'connected'
              ? 'Live'
              : connection === 'connecting'
                ? 'Connecting'
                : 'Offline'}
          </span>
        </div>
      </div>

      {friendsLoading ? (
        <div className="panel chat-panel">
          <Spinner label="Loading friends" />
        </div>
      ) : friendsError ? (
        <div className="panel chat-panel">
          <div className="inline-error" role="alert">
            <span>{friendsError}</span>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => setFriendsNonce((value) => value + 1)}
            >
              Retry
            </button>
          </div>
        </div>
      ) : friends.length === 0 ? (
        <div className="empty-state">
          <Icon name="user" size={32} />
          <p>Add a friend first. Chat works with accepted friends only.</p>
          <button className="btn btn-primary" onClick={() => navigate('friends')}>
            <Icon name="plus" size={14} /> Add friends
          </button>
        </div>
      ) : (
        <div className="chat-panel">
          <aside className="chat-list" aria-label="Conversations">
            <div className="chat-list-head">
              <span className="eyebrow">Conversations</span>
              {totalUnread > 0 && <span className="chat-unread-total">{totalUnread}</span>}
            </div>
            <label className="chat-search">
              <Icon name="search" size={13} />
              <input
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="Search friends"
                aria-label="Search friends"
              />
            </label>
            <div className="chat-list-rows">
              {visibleFriends.length === 0 ? (
                <p className="fine-print" style={{ padding: '10px 12px' }}>
                  No friends match that search.
                </p>
              ) : (
                visibleFriends.map((friend) => {
                  const list = threads[friend.code] ?? []
                  const last = list.length ? list[list.length - 1] : undefined
                  const count = unread[friend.code] ?? 0
                  const preview = last
                    ? `${last.from === myCode ? 'You: ' : ''}${last.text}`
                    : 'No messages yet'
                  return (
                    <button
                      key={friend.code}
                      type="button"
                      className={`chat-list-row${selected === friend.code ? ' active' : ''}`}
                      aria-current={selected === friend.code ? 'true' : undefined}
                      onClick={() => chooseFriend(friend.code)}
                    >
                      <SkinAvatar name={friend.name} uuid={friend.uuid} size={34} radius={10} />
                      <span className="chat-list-copy">
                        <span className="chat-list-name">
                          {friend.name}
                          {last && <span className="chat-list-time">{shortStamp(last.createdAt)}</span>}
                        </span>
                        <span className="chat-list-preview">{preview}</span>
                      </span>
                      {count > 0 && (
                        <span className="chat-unread" aria-label={`${count} unread`}>
                          {count > 99 ? '99+' : count}
                        </span>
                      )}
                    </button>
                  )
                })
              )}
            </div>
          </aside>

          <section className="chat-thread" aria-label={selectedFriend ? `Chat with ${selectedFriend.name}` : 'Chat'}>
            {!selected || !selectedFriend ? (
              <div className="chat-placeholder">
                <Icon name="message" size={30} />
                <h3>Pick a friend</h3>
                <p>Choose a conversation on the left to start chatting.</p>
              </div>
            ) : (
              <>
                <header className="chat-thread-head">
                  <SkinAvatar name={selectedFriend.name} uuid={selectedFriend.uuid} size={30} radius={9} />
                  <div className="chat-thread-who">
                    <strong>{selectedFriend.name}</strong>
                    <span className="friend-code-small">{selectedFriend.code}</span>
                  </div>
                  {connection !== 'connected' && (
                    <span className="chat-thread-note">
                      {connection === 'connecting' ? 'Connecting…' : 'Offline.'}
                    </span>
                  )}
                </header>

                <div
                  className="chat-messages"
                  ref={scrollRef}
                  onScroll={onScroll}
                  role="log"
                  aria-live="polite"
                  aria-relevant="additions"
                >
                  {messages.length >= HISTORY_PAGE && (
                    <p className="chat-history-note">Older messages aren’t shown here.</p>
                  )}
                  {historyLoading && messages.length === 0 ? (
                    <Spinner label="Loading messages" />
                  ) : historyError && messages.length === 0 ? (
                    <div className="chat-inline-error">
                      <p>Could not load this conversation.</p>
                      <button
                        className="btn btn-soft btn-sm"
                        onClick={() => void loadHistory(selectedFriend.code, true)}
                      >
                        <Icon name="refresh" size={13} /> Retry
                      </button>
                    </div>
                  ) : messages.length === 0 ? (
                    <p className="chat-empty-thread">
                      No messages yet. Say hello to {selectedFriend.name}.
                    </p>
                  ) : (
                    renderedMessages.map(({ message, mine, day, time }) => (
                      <div key={message.id}>
                        {day && <div className="chat-day">{day}</div>}
                        <div className={`chat-bubble-row${mine ? ' mine' : ''}`}>
                          <div className={`chat-bubble${mine ? ' mine' : ''}`}>
                            <span className="chat-bubble-text">{message.text}</span>
                            <span className="chat-bubble-time">{time}</span>
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                  {typingInThread && (
                    <div className="chat-typing" aria-live="polite">
                      <span className="chat-typing-dots">
                        <i />
                        <i />
                        <i />
                      </span>
                      {typing?.name ?? selectedFriend.name} is typing
                    </div>
                  )}
                </div>

                <ChatComposer
                  key={selectedFriend.code}
                  friendCode={selectedFriend.code}
                  friendName={selectedFriend.name}
                  onSend={sendMessage}
                  onTyping={notifyTyping}
                />
              </>
            )}
          </section>
        </div>
      )}
    </div>
  )
}
