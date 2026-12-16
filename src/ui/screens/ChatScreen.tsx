import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Alert,
  Avatar,
  Box,
  Button,
  Chip,
  Drawer,
  Fade,
  IconButton,
  InputAdornment,
  Paper,
  Popover,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import SendRoundedIcon from '@mui/icons-material/SendRounded';
import SmartToyRoundedIcon from '@mui/icons-material/SmartToyRounded';
import PersonRoundedIcon from '@mui/icons-material/PersonRounded';
import MenuRoundedIcon from '@mui/icons-material/MenuRounded';
import EditRoundedIcon from '@mui/icons-material/EditRounded';
import ReplayRoundedIcon from '@mui/icons-material/ReplayRounded';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import ChevronLeftRoundedIcon from '@mui/icons-material/ChevronLeftRounded';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import AttachFileRoundedIcon from '@mui/icons-material/AttachFileRounded';
import { ChatSidebar } from '../components/ChatSidebar.js';
import { Markdown } from '../components/Markdown.js';
import { PresenceFeed } from '../components/PresenceFeed.js';
import { VoiceControls, type VoiceTurnMeta } from '../components/VoiceControls.js';
import { ArtifactReferencePicker } from '../components/ArtifactReferencePicker.js';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { ApiError, errorMessage } from '../services/apiClient.js';
import {
  deleteConversation,
  downloadConversation,
  getConversation,
  listConversations,
  sendChat,
  showVersion,
  updateConversation,
  type ChatMessage,
  type Conversation,
} from '../services/chatApi.js';

interface UiMessage {
  id: string;
  /** Position in the saved conversation; a message not yet saved has none. */
  seq?: number;
  sender: 'user' | 'assistant';
  text: string;
  timestamp: number;
  status?: ChatMessage['status'];
  /** Other versions of this message exist (an edited question, a regenerated answer). */
  branch?: ChatMessage['branch'];
  /** Not saved on the server (yet): it has no id there to edit or regenerate by. */
  local?: boolean;
  /** Who wrote it, in a chat with several people (Telegram, Slack). */
  author?: string;
}

const fromServer = (m: ChatMessage): UiMessage => ({ id: m.id, seq: m.seq, sender: m.role, text: m.content, timestamp: m.createdAt, status: m.status, branch: m.branch, author: m.author });

/** The latest page from the server over what is shown: older pages the person loaded stay, everything from the page's start is replaced. */
const mergeLatest = (shown: UiMessage[], latest: UiMessage[]): UiMessage[] => {
  const first = latest[0]?.seq;
  if (first === undefined) return shown;
  return [...shown.filter((m) => m.seq !== undefined && m.seq < first), ...latest];
};

/** Which chat was open last, so coming back to the tab (or reloading) continues it. */
const ACTIVE_KEY = 'pipeline.chat.active';
const remembered = {
  get(): string | null {
    try {
      return window.localStorage.getItem(ACTIVE_KEY);
    } catch {
      return null;
    }
  },
  set(id: string | null): void {
    try {
      if (id) window.localStorage.setItem(ACTIVE_KEY, id);
      else window.localStorage.removeItem(ACTIVE_KEY);
    } catch {
      // Storage can be blocked; the chat still works, it just is not reopened next time
    }
  },
};

/** Stands for "a chat that is not saved yet" when comparing which chat is open. */
const NEW_CHAT = '__new__';
const POLL_MS = 2000;
const SEARCH_DEBOUNCE_MS = 250;

export const ChatScreen: React.FC = () => {
  const [params, setParams] = useSearchParams();
  const urlId = params.get('c');

  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingChat, setLoadingChat] = useState(false);
  const [input, setInput] = useState('');
  /** Which chat a turn is being sent in (NEW_CHAT for one not saved yet), or null. */
  const [sending, setSending] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  /** What the assistant is doing before its first word ("Checking the system..."), as the server reports it. */
  const [stage, setStage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The open chat as the server holds it (its channel decides whether it can be answered here). */
  const [current, setCurrent] = useState<Conversation | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);

  // undefined: not loaded yet; null: this server does not save chats
  const [conversations, setConversations] = useState<Conversation[] | null | undefined>(undefined);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Artifacts attached as context for the next message (the Agent Artifacts & Deliverables Hub's deliverables)
  const [attachedIds, setAttachedIds] = useState<string[]>([]);
  const [attachAnchor, setAttachAnchor] = useState<HTMLElement | null>(null);
  const artifacts = useAgentPipelineStore((s) => s.artifacts);
  const artifactTitle = (id: string) => artifacts.find((a) => a.artifactId === id)?.title ?? id;

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const skipScrollRef = useRef(false);
  /** The chat open right now (null: a new one), readable from a stream that outlives a render. Follows the address; a send that creates a chat sets it first. */
  const viewRef = useRef<string | null>(urlId);
  /** The chat this screen is itself writing (just created by a send), whose messages must not be reloaded over the stream. */
  const liveRef = useRef<string | null>(null);
  const listRequest = useRef(0);
  const restored = useRef(false);

  const historyOn = conversations !== null;
  const openKey = urlId ?? NEW_CHAT;
  const busy = sending === openKey;
  const lastMessage = messages[messages.length - 1];
  const awaitingServer = !busy && lastMessage?.sender === 'assistant' && lastMessage.status === 'pending';

  // ---- the list ----

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search]);

  const refreshList = useCallback(async () => {
    const request = ++listRequest.current;
    try {
      const list = await listConversations({ q: debouncedSearch, archived: showArchived });
      // Typing fast sends several requests; only the newest one's answer is shown
      if (request === listRequest.current) setConversations(list);
    } catch (err) {
      if (request === listRequest.current) setError(errorMessage(err));
    }
  }, [debouncedSearch, showArchived]);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  // ---- the open chat ----

  // Back on the tab with no chat named in the address: continue the one that was open
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    const last = remembered.get();
    if (!urlId && last) setParams({ c: last }, { replace: true });
  }, [urlId, setParams]);

  useEffect(() => {
    viewRef.current = urlId;
    setEditing(null);
    if (!urlId) {
      setMessages([]);
      setHasMore(false);
      setCurrent(null);
      return;
    }
    remembered.set(urlId);
    if (liveRef.current === urlId) return;
    let cancelled = false;
    setLoadingChat(true);
    getConversation(urlId)
      .then((page) => {
        if (cancelled) return;
        setMessages(page.messages.map(fromServer));
        setHasMore(page.hasMore);
        setCurrent(page.conversation);
        setError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) {
          // The chat was deleted (here or elsewhere): forget it and start fresh
          remembered.set(null);
          setParams({}, { replace: true });
        } else {
          setError(errorMessage(err));
        }
      })
      .finally(() => !cancelled && setLoadingChat(false));
    return () => {
      cancelled = true;
    };
  }, [urlId, setParams]);

  // An answer is on its way in a chat that was reloaded (or left and reopened): follow it until it lands
  useEffect(() => {
    if (!awaitingServer || !urlId) return;
    const timer = setInterval(() => {
      void getConversation(urlId)
        .then((page) => {
          if (viewRef.current !== urlId) return;
          setMessages((shown) => mergeLatest(shown, page.messages.map(fromServer)));
          if (!page.messages.some((m) => m.status === 'pending')) void refreshList();
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [awaitingServer, urlId, refreshList]);

  useEffect(() => {
    if (skipScrollRef.current) {
      skipScrollRef.current = false;
      return;
    }
    messagesEndRef.current?.scrollIntoView?.({ behavior: 'smooth' });
  }, [messages]);

  const loadEarlier = async () => {
    const first = messages.find((m) => m.seq !== undefined)?.seq;
    if (!urlId || first === undefined) return;
    try {
      const page = await getConversation(urlId, first);
      skipScrollRef.current = true;
      setMessages((shown) => [...page.messages.map(fromServer), ...shown]);
      setHasMore(page.hasMore);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  // ---- sending ----

  /** Shows the server's version of the open chat (after a turn that changed which versions exist, or a switch of version). */
  const reloadChat = async (id: string) => {
    try {
      const page = await getConversation(id);
      if (viewRef.current !== id) return;
      setMessages(page.messages.map(fromServer));
      setHasMore(page.hasMore);
      setCurrent(page.conversation);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  /** One turn: a new message, an edited one (`editMessageId`) or an answer asked again (`regenerateMessageId`). */
  const runTurn = async ({ text, editMessageId, regenerateMessageId, referenceArtifactIds }: { text: string; editMessageId?: string; regenerateMessageId?: string; referenceArtifactIds?: string[] }) => {
    if (busy || (!text && !regenerateMessageId)) return;

    const startedIn = urlId;
    const turn = { id: startedIn as string | null };
    /** Whether the chat the answer belongs to is the one on screen (the person may have opened another while it writes). */
    const visible = () => viewRef.current === turn.id;
    const revising = Boolean(editMessageId || regenerateMessageId);
    const ids = { user: `u-${Date.now()}`, assistant: `a-${Date.now()}` };
    let saved = false;
    setSending(openKey);
    setError(null);
    setEditing(null);
    setMessages((prev) => {
      // A new version replaces what followed the message on screen; the old ones stay on the server, one click away
      const at = revising ? prev.findIndex((m) => m.id === (editMessageId ?? regenerateMessageId)) : -1;
      const base = at >= 0 ? prev.slice(0, at) : prev;
      return regenerateMessageId ? base : [...base, { id: ids.user, sender: 'user', text, timestamp: Date.now(), status: 'complete', local: true }];
    });

    // The assistant's message appears with its first words and grows as the model writes; the final reply then replaces it
    let started = false;
    const upsert = (reply: string) => {
      // Decided now, not inside the updater: React runs that later, when `started` has already changed
      const append = !started;
      started = true;
      if (!visible()) return;
      setStreaming(true);
      setMessages((prev) =>
        append
          ? [...prev, { id: ids.assistant, sender: 'assistant', text: reply, timestamp: Date.now(), status: 'complete', local: !saved }]
          : prev.map((m) => (m.id === ids.assistant ? { ...m, text: reply } : m))
      );
    };
    let streamed = '';

    try {
      const data = await sendChat(
        text,
        (delta) => {
          streamed += delta;
          upsert(streamed);
        },
        {
          conversationId: startedIn ?? undefined,
          onStatus: (status) => visible() && setStage(status.text),
          editMessageId,
          regenerateMessageId,
          referenceArtifactIds,
          onMeta: (meta) => {
            turn.id = meta.conversationId;
            saved = true;
            // The messages now have their ids on the server, which is what editing and regenerating go by
            const localUser = ids.user;
            ids.user = meta.userMessageId;
            ids.assistant = meta.assistantMessageId;
            if (!regenerateMessageId) setMessages((prev) => prev.map((m) => (m.id === localUser ? { ...m, id: meta.userMessageId, local: false } : m)));
            if (!startedIn && viewRef.current === null) {
              // A new chat was just saved: show it in the address and the list without reloading what is already on screen
              liveRef.current = meta.conversationId;
              viewRef.current = meta.conversationId;
              setSending(meta.conversationId);
              setParams({ c: meta.conversationId }, { replace: true });
            }
            void refreshList();
          },
        }
      );
      upsert(data.reply || 'No response.');
    } catch (err: any) {
      upsert(`Error: ${err?.message || 'Failed to connect'}`);
    } finally {
      liveRef.current = null;
      setSending(null);
      setStreaming(false);
      setStage(null);
      void refreshList();
      // The versions of the edited question or regenerated answer (and who their neighbours are) are known to the server
      if (revising && turn.id && visible()) void reloadChat(turn.id);
    }
  };

  /** Something was said by voice: its chat turn is open on the server (a new chat is followed into the address, as a typed one is). */
  const voiceTurn = (meta: VoiceTurnMeta) => {
    const id = meta.conversationId;
    if (!id) return;
    if (viewRef.current === null) {
      viewRef.current = id;
      setParams({ c: id }, { replace: true });
    }
    if (viewRef.current === id) void reloadChat(id);
    void refreshList();
  };

  const handleSend = () => {
    const text = input.trim();
    if (!text || busy) return;
    setInput('');
    const referenceArtifactIds = attachedIds.length ? attachedIds : undefined;
    setAttachedIds([]);
    void runTurn({ text, referenceArtifactIds });
  };

  const switchVersion = async (messageId: string) => {
    if (!urlId || busy) return;
    try {
      await showVersion(urlId, messageId);
      await reloadChat(urlId);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const copyText = (text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => setError('Could not copy to the clipboard'));
  };

  // ---- the sidebar's actions ----

  const startNewChat = () => {
    remembered.set(null);
    setParams({}, { replace: true });
    setDrawerOpen(false);
  };

  const openChat = (id: string) => {
    setParams({ c: id });
    setDrawerOpen(false);
  };

  const act = async (action: () => Promise<unknown>, after?: () => void) => {
    try {
      await action();
      after?.();
      await refreshList();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const sidebar = historyOn && (
    <ChatSidebar
      conversations={conversations ?? []}
      activeId={urlId}
      loading={conversations === undefined}
      search={search}
      onSearch={setSearch}
      showArchived={showArchived}
      onShowArchived={setShowArchived}
      onSelect={openChat}
      onNew={startNewChat}
      onRename={(id, title) => void act(() => updateConversation(id, { title }))}
      onPin={(c) => void act(() => updateConversation(c.id, { pinned: !c.pinned }))}
      onArchive={(c) => void act(() => updateConversation(c.id, { archived: !c.archived }), () => c.id === urlId && !showArchived && startNewChat())}
      onDelete={(id) => void act(() => deleteConversation(id), () => id === urlId && startNewChat())}
      onExport={(c, format) => void downloadConversation(c.id, format).catch((err) => setError(errorMessage(err)))}
    />
  );

  const activeTitle = current?.id === urlId ? current.title : conversations?.find((c) => c.id === urlId)?.title;
  /** A chat that came from Telegram or Slack is shown here, but answered there. */
  const readOnlyChannel = current?.id === urlId && current.channel !== 'web' ? current.channel : null;

  return (
    <Box sx={{ height: 'calc(100vh - 120px)', display: 'flex', gap: 2 }}>
      {sidebar && (
        <>
          <Paper
            elevation={0}
            sx={{ display: { xs: 'none', md: 'flex' }, flexDirection: 'column', width: 280, flexShrink: 0, borderRadius: 4, border: '1px solid', borderColor: 'divider', overflow: 'hidden' }}
          >
            {sidebar}
          </Paper>
          <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)} sx={{ display: { md: 'none' } }} slotProps={{ paper: { sx: { width: 300 } } }}>
            {sidebar}
          </Drawer>
        </>
      )}

      <Box sx={{ flexGrow: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}>
            {historyOn && (
              <IconButton aria-label='Show chats' onClick={() => setDrawerOpen(true)} sx={{ display: { md: 'none' } }}>
                <MenuRoundedIcon />
              </IconButton>
            )}
            <SmartToyRoundedIcon sx={{ color: 'primary.main', fontSize: 28 }} />
            <Typography variant='h5' sx={{ fontWeight: 800 }} noWrap>
              Seraph
            </Typography>
            {activeTitle && (
              <Typography variant='body2' color='text.secondary' noWrap sx={{ minWidth: 0 }}>
                {activeTitle}
              </Typography>
            )}
          </Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexShrink: 0 }}>
            {!readOnlyChannel && <VoiceControls conversationId={urlId ?? undefined} onTurn={voiceTurn} onSettled={(id) => id && viewRef.current === id && void reloadChat(id)} />}
            <Chip label='Profile: assistant' size='small' color='primary' variant='outlined' sx={{ fontWeight: 600, borderRadius: 2 }} />
          </Box>
        </Box>

        {error && (
          <Alert severity='error' onClose={() => setError(null)}>
            {error}
          </Alert>
        )}

        <PresenceFeed />

        <Paper
          elevation={0}
          sx={{
            flexGrow: 1,
            overflowY: 'auto',
            p: 3,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            backgroundColor: 'rgba(15, 23, 42, 0.4)',
            border: '1px solid rgba(255, 255, 255, 0.05)',
            borderRadius: 4,
          }}
        >
          {hasMore && (
            <Button size='small' onClick={() => void loadEarlier()} sx={{ alignSelf: 'center', textTransform: 'none' }}>
              Load earlier messages
            </Button>
          )}
          {messages.length === 0 && !loadingChat && (
            <Bubble sender='assistant' text='Hello. I am your personal assistant. How can I help you today?' />
          )}
          {messages
            .filter((m) => !(m.status === 'pending' && !m.text))
            .map((msg) => {
              const settled = !busy && !msg.local && msg.status !== 'pending' && !readOnlyChannel;
              return (
                <Fade in key={msg.id}>
                  <Box>
                    {editing?.id === msg.id ? (
                      <EditBox
                        text={editing.text}
                        onChange={(text) => setEditing({ id: msg.id, text })}
                        onCancel={() => setEditing(null)}
                        onSave={() => editing.text.trim() && void runTurn({ text: editing.text.trim(), editMessageId: msg.id })}
                      />
                    ) : (
                      <Bubble
                        sender={msg.sender}
                        text={msg.text}
                        timestamp={msg.timestamp}
                        status={msg.status}
                        author={msg.author}
                        branch={msg.branch}
                        onVersion={msg.branch && !msg.local ? (id) => void switchVersion(id) : undefined}
                        versionsLocked={busy}
                        onCopy={msg.text ? () => copyText(msg.text) : undefined}
                        onEdit={settled && msg.sender === 'user' ? () => setEditing({ id: msg.id, text: msg.text }) : undefined}
                        onRegenerate={settled && msg.sender === 'assistant' ? () => void runTurn({ text: '', regenerateMessageId: msg.id }) : undefined}
                      />
                    )}
                  </Box>
                </Fade>
              );
            })}
          {((busy && !streaming) || awaitingServer) && (
            <Fade in>
              <Box sx={{ display: 'flex', gap: 2, alignItems: 'center' }}>
                <Avatar sx={{ bgcolor: 'secondary.dark', width: 36, height: 36 }}>
                  <SmartToyRoundedIcon fontSize='small' />
                </Avatar>
                <Typography variant='body2' color='text.secondary' sx={{ fontStyle: 'italic' }}>
                  {stage ?? 'Assistant is thinking...'}
                </Typography>
              </Box>
            </Fade>
          )}
          <div ref={messagesEndRef} />
        </Paper>

        {readOnlyChannel ? (
          <Alert severity='info' sx={{ borderRadius: 4, textTransform: 'none' }}>
            This chat is from {readOnlyChannel}. It is kept here to read; answer it in {readOnlyChannel}.
          </Alert>
        ) : (
        <Paper elevation={0} sx={{ p: 1, borderRadius: 4, backgroundColor: 'background.paper', border: '1px solid', borderColor: 'divider' }}>
          {attachedIds.length > 0 && (
            <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap', px: 1, pt: 0.5, pb: 1 }}>
              {attachedIds.map((id) => (
                <Chip
                  key={id}
                  size='small'
                  icon={<AttachFileRoundedIcon />}
                  label={artifactTitle(id)}
                  onDelete={() => setAttachedIds((ids) => ids.filter((i) => i !== id))}
                  color='primary'
                  variant='outlined'
                  sx={{ maxWidth: 260 }}
                />
              ))}
            </Box>
          )}
          <TextField
            fullWidth
            multiline
            maxRows={4}
            variant='outlined'
            placeholder='Send a message to your personal assistant...'
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            disabled={busy}
            sx={{ '& .MuiOutlinedInput-root': { borderRadius: 3, fieldset: { border: 'none' } } }}
            slotProps={{
              input: {
                startAdornment: (
                  <InputAdornment position='start'>
                    <Tooltip title='Attach an artifact as context'>
                      <IconButton aria-label='Attach artifact' onClick={(e) => setAttachAnchor(e.currentTarget)} disabled={busy}>
                        <AttachFileRoundedIcon fontSize='small' />
                      </IconButton>
                    </Tooltip>
                  </InputAdornment>
                ),
                endAdornment: (
                  <InputAdornment position='end'>
                    <IconButton
                      color='primary'
                      aria-label='Send'
                      onClick={() => void handleSend()}
                      disabled={!input.trim() || busy}
                      sx={{ bgcolor: input.trim() && !busy ? 'primary.main' : 'transparent', color: input.trim() && !busy ? '#fff' : 'inherit', '&:hover': { bgcolor: 'primary.dark' } }}
                    >
                      <SendRoundedIcon />
                    </IconButton>
                  </InputAdornment>
                ),
              },
            }}
          />
        </Paper>
        )}

        <Popover
          open={Boolean(attachAnchor)}
          anchorEl={attachAnchor}
          onClose={() => setAttachAnchor(null)}
          anchorOrigin={{ vertical: 'top', horizontal: 'left' }}
          transformOrigin={{ vertical: 'bottom', horizontal: 'left' }}
        >
          <Box sx={{ p: 2, width: 360 }}>
            <ArtifactReferencePicker value={attachedIds} onChange={setAttachedIds} />
          </Box>
        </Popover>
      </Box>
    </Box>
  );
};

interface BubbleProps {
  sender: 'user' | 'assistant';
  text: string;
  timestamp?: number;
  status?: ChatMessage['status'];
  author?: string;
  branch?: ChatMessage['branch'];
  /** Opens the version with this id (the neighbour in the "2 / 3" switcher). */
  onVersion?: (messageId: string) => void;
  versionsLocked?: boolean;
  onCopy?: () => void;
  onEdit?: () => void;
  onRegenerate?: () => void;
}

const Bubble: React.FC<BubbleProps> = ({ sender, text, timestamp, status, author, branch, onVersion, versionsLocked, onCopy, onEdit, onRegenerate }) => (
  <Box sx={{ display: 'flex', gap: 2, alignItems: 'flex-start', flexDirection: sender === 'user' ? 'row-reverse' : 'row', '&:hover .bubble-actions': { opacity: 1 } }}>
    <Avatar sx={{ bgcolor: sender === 'user' ? 'primary.dark' : 'secondary.dark', width: 36, height: 36 }}>
      {sender === 'user' ? <PersonRoundedIcon fontSize='small' /> : <SmartToyRoundedIcon fontSize='small' />}
    </Avatar>
    <Box sx={{ maxWidth: '75%', minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: sender === 'user' ? 'flex-end' : 'flex-start' }}>
      <Paper
        sx={{
          p: 2,
          borderRadius: sender === 'user' ? '16px 4px 16px 16px' : '4px 16px 16px 16px',
          backgroundColor: sender === 'user' ? 'primary.main' : 'background.paper',
          backgroundImage: 'none',
          color: sender === 'user' ? '#fff' : status === 'error' ? 'error.main' : 'text.primary',
          boxShadow: '0 4px 12px rgba(0,0,0,0.1)',
        }}
      >
        {author && sender === 'user' && (
          <Typography variant='caption' sx={{ display: 'block', fontWeight: 700, opacity: 0.85 }}>
            {author}
          </Typography>
        )}
        {sender === 'assistant' && status !== 'error' ? (
          <Markdown>{text}</Markdown>
        ) : (
          <Typography variant='body1' sx={{ whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>
            {text}
          </Typography>
        )}
        <Typography variant='caption' sx={{ display: 'block', mt: 1, opacity: 0.7, textAlign: sender === 'user' ? 'right' : 'left' }}>
          {status === 'pending' ? 'Writing · ' : status === 'interrupted' ? 'Interrupted · ' : ''}
          {timestamp !== undefined ? new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}
        </Typography>
      </Paper>
      <Box className='bubble-actions' sx={{ display: 'flex', alignItems: 'center', gap: 0.25, mt: 0.25, opacity: branch ? 1 : 0.35, transition: 'opacity 120ms' }}>
        {branch && onVersion && (
          <>
            <IconButton size='small' aria-label='Previous version' disabled={versionsLocked || !branch.prevId} onClick={() => branch.prevId && onVersion(branch.prevId)}>
              <ChevronLeftRoundedIcon fontSize='small' />
            </IconButton>
            <Typography variant='caption' color='text.secondary' aria-label={`Version ${branch.index + 1} of ${branch.count}`}>
              {branch.index + 1} / {branch.count}
            </Typography>
            <IconButton size='small' aria-label='Next version' disabled={versionsLocked || !branch.nextId} onClick={() => branch.nextId && onVersion(branch.nextId)}>
              <ChevronRightRoundedIcon fontSize='small' />
            </IconButton>
          </>
        )}
        {onEdit && (
          <IconButton size='small' aria-label='Edit message' onClick={onEdit}>
            <EditRoundedIcon fontSize='small' />
          </IconButton>
        )}
        {onRegenerate && (
          <IconButton size='small' aria-label='Regenerate answer' onClick={onRegenerate}>
            <ReplayRoundedIcon fontSize='small' />
          </IconButton>
        )}
        {onCopy && (
          <IconButton size='small' aria-label='Copy message' onClick={onCopy}>
            <ContentCopyRoundedIcon fontSize='small' />
          </IconButton>
        )}
      </Box>
    </Box>
  </Box>
);

/** The question being edited, in place of its bubble. */
const EditBox: React.FC<{ text: string; onChange: (text: string) => void; onSave: () => void; onCancel: () => void }> = ({ text, onChange, onSave, onCancel }) => (
  <Paper variant='outlined' sx={{ p: 1.5, ml: 'auto', maxWidth: '75%', borderRadius: 3 }}>
    <TextField
      autoFocus
      fullWidth
      multiline
      maxRows={8}
      value={text}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) onSave();
        if (e.key === 'Escape') onCancel();
      }}
      helperText='Saving asks again from here. The original message stays as an earlier version.'
    />
    <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, mt: 1 }}>
      <Button size='small' onClick={onCancel}>
        Cancel
      </Button>
      <Button size='small' variant='contained' disabled={!text.trim()} onClick={onSave}>
        Save and send
      </Button>
    </Box>
  </Paper>
);
