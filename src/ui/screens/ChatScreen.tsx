import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Chip,
  Drawer,
  Fade,
  IconButton,
  LinearProgress,
  Paper,
  Popover,
  TextField,
  Typography,
} from '@mui/material';
import EditRoundedIcon from '@mui/icons-material/EditRounded';
import ReplayRoundedIcon from '@mui/icons-material/ReplayRounded';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import ChevronLeftRoundedIcon from '@mui/icons-material/ChevronLeftRounded';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import AutoAwesomeRoundedIcon from '@mui/icons-material/AutoAwesomeRounded';
import { ChatSidebar } from '../components/ChatSidebar.js';
import { ChatTopHeader, type ServerHealthSummary } from '../components/ChatTopHeader.js';
import { ChatProgressStrip, type BreadcrumbSegment, type LiveSessionState } from '../components/ChatProgressStrip.js';
import { ChatInputDock, DOCK_BASE_HEIGHT } from '../components/ChatInputDock.js';
import { Markdown } from '../components/Markdown.js';
import { PresenceFeed } from '../components/PresenceFeed.js';
import { VoiceFaceOverlay } from '../components/VoiceFaceOverlay.js';
import { ArtifactReferencePicker } from '../components/ArtifactReferencePicker.js';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { useVoiceSession, type VoiceTurnMeta } from '../hooks/useVoiceSession.js';
import { AgentPipelinePath } from '../routes/path.js';
import { ApiError, errorMessage } from '../services/apiClient.js';
import type { ChatJobUpdateFrame } from '../services/chatWsClient.js';
import {
  chatWsClient,
  deleteConversation,
  downloadConversation,
  getConversation,
  listConversations,
  sendChat,
  showVersion,
  updateConversation,
  type ChatMessage,
  type ChatTransportState,
  type Conversation,
} from '../services/chatApi.js';

export interface ChatScreenProps {
  serverHealth?: ServerHealthSummary | null;
  logCount?: number;
  onOpenLogs?: () => void;
  githubAuthState?: 'disconnected' | 'pending_device' | 'authenticated' | 'error';
  githubLogin?: string;
  onOpenGithubAuth?: () => void;
}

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
  /** Verifiable local SLM / reflex attribution reported on turn completion. */
  model?: string;
  provider?: 'primary' | 'secondary' | 'reflex';
  lane?: string;
  latencyMs?: number;
  /** Out-of-band async handoff update metadata (from `AsyncHandoffBus`). */
  jobUpdate?: { jobId: string; event: ChatJobUpdateFrame['event']; voiceDeferred?: boolean };
}

const fromServer = (m: ChatMessage): UiMessage => ({
  id: m.id,
  seq: m.seq,
  sender: m.role,
  text: m.content,
  timestamp: m.createdAt,
  status: m.status,
  branch: m.branch,
  author: m.author,
});

/** The latest page from the server over what is shown: older pages the person loaded stay, everything from the page's start is replaced. */
const mergeLatest = (shown: UiMessage[], latest: UiMessage[]): UiMessage[] => {
  const first = latest[0]?.seq;
  if (first === undefined) return shown;
  const byId = new Map(shown.map((m) => [m.id, m]));
  const mergedLatest = latest.map((m) => {
    const prev = byId.get(m.id);
    return prev && (prev.model || prev.provider)
      ? { ...m, model: prev.model, provider: prev.provider, lane: prev.lane, latencyMs: prev.latencyMs }
      : m;
  });
  return [...shown.filter((m) => m.seq !== undefined && m.seq < first), ...mergedLatest];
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

export const ChatScreen: React.FC<ChatScreenProps> = ({
  serverHealth,
  logCount,
  onOpenLogs,
  githubAuthState,
  githubLogin,
  onOpenGithubAuth,
}) => {
  const navigate = useNavigate();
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
  /** Chronological step markers streamed during an active multi-step turn. */
  const [turnSteps, setTurnSteps] = useState<string[]>([]);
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
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(false);
  const [orbOpen, setOrbOpen] = useState(false);
  const [dockHeight, setDockHeight] = useState(DOCK_BASE_HEIGHT + 20);
  const [transportState, setTransportState] = useState<ChatTransportState>('connecting');

  useEffect(() => chatWsClient.subscribeState(setTransportState), []);
  useEffect(() => {
    chatWsClient.setConversation(urlId);
  }, [urlId]);
  useEffect(
    () =>
      chatWsClient.subscribeJobUpdates((frame) => {
        if (viewRef.current !== frame.conversationId) return;
        const msgId = frame.assistantMessageId ?? `job-${frame.jobId}-${frame.event}`;
        const text =
          frame.event === 'job.needs_input' && frame.question
            ? `**Needs input (${frame.title}):** ${frame.question}`
            : frame.message;
        setMessages((prev) => {
          if (prev.some((m) => m.id === msgId)) return prev;
          return [
            ...prev,
            {
              id: msgId,
              sender: 'assistant',
              text,
              timestamp: frame.at,
              status: frame.event === 'job.failed' ? 'error' : 'complete',
              local: !frame.assistantMessageId,
              jobUpdate: { jobId: frame.jobId, event: frame.event, voiceDeferred: frame.voiceDeferred },
            },
          ];
        });
      }),
    []
  );

  // Artifacts attached as context for the next message
  const [attachedIds, setAttachedIds] = useState<string[]>([]);
  const [attachAnchor, setAttachAnchor] = useState<HTMLElement | null>(null);

  const artifacts = useAgentPipelineStore((s) => s.artifacts);
  const executionState = useAgentPipelineStore((s) => s.executionState);
  const dagNodes = useAgentPipelineStore((s) => s.dagNodes);
  const openInspector = useAgentPipelineStore((s) => s.openInspector);
  const currentStep = dagNodes.find((n) => n.status === 'running');

  const artifactTitle = (id: string) => artifacts.find((a) => a.artifactId === id)?.title ?? id;

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const skipScrollRef = useRef(false);
  const viewRef = useRef<string | null>(urlId);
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
      if (request === listRequest.current) setConversations(list);
    } catch (err) {
      if (request === listRequest.current) setError(errorMessage(err));
    }
  }, [debouncedSearch, showArchived]);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  // ---- the open chat ----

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
  }, [messages, stage, turnSteps.length]);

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

  const reloadChat = useCallback(async (id: string) => {
    try {
      const page = await getConversation(id);
      if (viewRef.current !== id) return;
      setMessages(page.messages.map(fromServer));
      setHasMore(page.hasMore);
      setCurrent(page.conversation);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  const runTurn = async ({
    text,
    editMessageId,
    regenerateMessageId,
    referenceArtifactIds,
  }: {
    text: string;
    editMessageId?: string;
    regenerateMessageId?: string;
    referenceArtifactIds?: string[];
  }) => {
    if (busy || (!text && !regenerateMessageId)) return;

    const startedIn = urlId;
    const turn = { id: startedIn as string | null };
    const visible = () => viewRef.current === turn.id;
    const revising = Boolean(editMessageId || regenerateMessageId);
    const ids = { user: `u-${Date.now()}`, assistant: `a-${Date.now()}` };
    let saved = false;
    setSending(openKey);
    setError(null);
    setEditing(null);
    setTurnSteps([]);
    setMessages((prev) => {
      const at = revising ? prev.findIndex((m) => m.id === (editMessageId ?? regenerateMessageId)) : -1;
      const base = at >= 0 ? prev.slice(0, at) : prev;
      return regenerateMessageId
        ? base
        : [...base, { id: ids.user, sender: 'user', text, timestamp: Date.now(), status: 'complete', local: true }];
    });

    let started = false;
    const upsert = (
      reply: string,
      meta?: Pick<UiMessage, 'model' | 'provider' | 'lane' | 'latencyMs'>
    ) => {
      const append = !started;
      started = true;
      if (!visible()) return;
      setStreaming(true);
      const attr = meta
        ? {
            ...(meta.model ? { model: meta.model } : {}),
            ...(meta.provider ? { provider: meta.provider } : {}),
            ...(meta.lane ? { lane: meta.lane } : {}),
            ...(typeof meta.latencyMs === 'number' ? { latencyMs: meta.latencyMs } : {}),
          }
        : undefined;
      setMessages((prev) =>
        append
          ? [...prev, { id: ids.assistant, sender: 'assistant', text: reply, timestamp: Date.now(), status: 'complete', local: !saved, ...attr }]
          : prev.map((m) => (m.id === ids.assistant ? { ...m, text: reply, ...attr } : m))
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
          onStatus: (status) => {
            if (!visible()) return;
            setStage(status.text);
            setTurnSteps((prev) => (prev[prev.length - 1] === status.text ? prev : [...prev, status.text]));
          },
          editMessageId,
          regenerateMessageId,
          referenceArtifactIds,
          onMeta: (meta) => {
            turn.id = meta.conversationId;
            saved = true;
            const localUser = ids.user;
            ids.user = meta.userMessageId;
            ids.assistant = meta.assistantMessageId;
            if (!regenerateMessageId) {
              setMessages((prev) =>
                prev.map((m) => (m.id === localUser ? { ...m, id: meta.userMessageId, local: false } : m))
              );
            }
            if (!startedIn && viewRef.current === null) {
              liveRef.current = meta.conversationId;
              viewRef.current = meta.conversationId;
              setSending(meta.conversationId);
              setParams({ c: meta.conversationId }, { replace: true });
            }
            void refreshList();
          },
        }
      );
      upsert(data.reply || 'No response.', {
        model: data.model,
        provider: data.provider,
        lane: data.lane,
        latencyMs: data.latencyMs,
      });
    } catch (err: any) {
      upsert(`Error: ${err?.message || 'Failed to connect'}`);
    } finally {
      liveRef.current = null;
      setSending(null);
      setStreaming(false);
      setStage(null);
      setTurnSteps([]);
      void refreshList();
      if (revising && turn.id && visible()) void reloadChat(turn.id);
    }
  };

  // ---- synchronized voice session ----

  const handleVoiceTurn = useCallback(
    (meta: VoiceTurnMeta) => {
      const id = meta.conversationId;
      if (!id) return;
      if (viewRef.current === null) {
        viewRef.current = id;
        setParams({ c: id }, { replace: true });
      }
      if (viewRef.current === id) void reloadChat(id);
      void refreshList();
    },
    [reloadChat, refreshList, setParams]
  );

  const handleVoiceSettled = useCallback(
    (id?: string) => {
      if (id && viewRef.current === id) void reloadChat(id);
    },
    [reloadChat]
  );

  const voice = useVoiceSession({
    conversationId: urlId ?? undefined,
    onTurn: handleVoiceTurn,
    onSettled: handleVoiceSettled,
  });

  useEffect(() => {
    if (!voice.on) setOrbOpen(false);
  }, [voice.on]);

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

  // ---- sidebar actions ----

  const startNewChat = () => {
    remembered.set(null);
    setParams({}, { replace: true });
    setDrawerOpen(false);
  };

  const openChat = (id: string) => {
    setParams({ c: id });
    setDrawerOpen(false);
  };

  const toggleHistory = () => {
    if (window.matchMedia('(min-width: 900px)').matches) {
      setDesktopSidebarOpen((v) => !v);
    } else {
      setDrawerOpen((v) => !v);
    }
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
      onArchive={(c) =>
        void act(
          () => updateConversation(c.id, { archived: !c.archived }),
          () => c.id === urlId && !showArchived && startNewChat()
        )
      }
      onDelete={(id) => void act(() => deleteConversation(id), () => id === urlId && startNewChat())}
      onExport={(c, format) => void downloadConversation(c.id, format).catch((err) => setError(errorMessage(err)))}
    />
  );

  const activeTitle = current?.id === urlId ? current.title : conversations?.find((c) => c.id === urlId)?.title;
  const readOnlyChannel = current?.id === urlId && current.channel !== 'web' ? current.channel : null;

  // ---- synchronized real-time state, breadcrumbs, and progress ----

  const liveState: LiveSessionState = useMemo(() => {
    if (voice.on) {
      if (voice.state === 'listening' || voice.state === 'connecting' || voice.state === 'idle') return 'Listening';
      if (voice.state === 'transcribing' || voice.state === 'thinking') return 'Thinking';
      if (voice.state === 'speaking') return 'Acting';
    }
    if (executionState === 'running' || streaming) return 'Acting';
    if (busy || awaitingServer) return 'Thinking';
    return 'Idle';
  }, [voice.on, voice.state, executionState, streaming, busy, awaitingServer]);

  const activeStageLabel = currentStep
    ? `Step ${currentStep.id}/${dagNodes.length}: ${currentStep.name}`
    : stage || (voice.on && voice.status ? voice.status : undefined);

  const determinateProgress = useMemo(() => {
    if (executionState !== 'running' || dagNodes.length === 0) return undefined;
    const completed = dagNodes.filter((n) => n.status === 'completed').length;
    return Math.round((completed / dagNodes.length) * 100);
  }, [executionState, dagNodes]);

  const breadcrumbs: BreadcrumbSegment[] = useMemo(() => {
    const items: BreadcrumbSegment[] = [
      { id: 'home', label: 'Home', onClick: () => navigate(AgentPipelinePath.board) },
      { id: 'session', label: activeTitle || 'Seraph', onClick: historyOn ? toggleHistory : undefined },
    ];
    if (currentStep) {
      items.push({
        id: `dag-${currentStep.id}`,
        label: `Step ${currentStep.id}/${dagNodes.length} · ${currentStep.name}`,
        onClick: () => openInspector({ kind: 'step', id: currentStep.id }),
      });
    } else if (stage) {
      items.push({ id: 'stage', label: stage });
    } else if (voice.on && (voice.status || voice.route)) {
      items.push({ id: 'voice-step', label: voice.status || `Voice · ${voice.route}` });
    }
    return items;
  }, [navigate, activeTitle, historyOn, currentStep, dagNodes.length, openInspector, stage, voice.on, voice.status, voice.route]);

  return (
    <Box
      sx={{
        height: '100dvh',
        display: 'flex',
        overflow: 'hidden',
        backgroundColor: 'background.default',
      }}
    >
      {/* Collapsible history sidebar (desktop) & Drawer (mobile) */}
      {sidebar && (
        <>
          {desktopSidebarOpen && (
            <Paper
              elevation={0}
              sx={{
                display: { xs: 'none', md: 'flex' },
                flexDirection: 'column',
                width: 280,
                flexShrink: 0,
                borderRadius: 0,
                borderRight: '1px solid',
                borderColor: 'divider',
                overflow: 'hidden',
              }}
            >
              {sidebar}
            </Paper>
          )}
          <Drawer
            open={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            sx={{ display: { md: 'none' } }}
            slotProps={{ paper: { sx: { width: 300, backgroundColor: '#0b1220', backgroundImage: 'none' } } }}
          >
            {sidebar}
          </Drawer>
        </>
      )}

      {/* Single-column conversational viewport */}
      <Box sx={{ flexGrow: 1, minWidth: 0, display: 'flex', flexDirection: 'column', position: 'relative' }}>
        {/* 1. Decluttered 52dp Minimal Top Header */}
        <ChatTopHeader
          title={activeTitle || 'Seraph'}
          showHistoryToggle={historyOn}
          onToggleHistory={toggleHistory}
          onNewChat={startNewChat}
          voiceMode={voice.mode}
          onVoiceModeChange={voice.setMode}
          voiceActive={voice.on}
          onOpenVoiceOrb={() => setOrbOpen(true)}
          serverHealth={serverHealth}
          logCount={logCount}
          onOpenLogs={onOpenLogs}
          githubAuthState={githubAuthState}
          githubLogin={githubLogin}
          onOpenGithubAuth={onOpenGithubAuth}
          onNavigate={(path) => navigate(path)}
        />

        {/* 2. Sticky 34dp Breadcrumb & Real-Time State Progress Strip */}
        <ChatProgressStrip
          breadcrumbs={breadcrumbs}
          state={liveState}
          detail={activeStageLabel}
          progress={determinateProgress}
        />

        {(transportState === 'reconnecting' || transportState === 'fallback') && (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 0.5, px: 2 }}>
            <Chip
              data-testid='chat-transport-badge'
              size='small'
              variant='outlined'
              color={transportState === 'reconnecting' ? 'warning' : 'default'}
              label={transportState === 'reconnecting' ? 'Chat WS reconnecting…' : 'Chat using HTTP fallback'}
              sx={{ height: 22, fontSize: '0.7rem' }}
            />
          </Box>
        )}

        {/* 3. Scrollable Single-Column Main Canvas */}
        <Box
          component='main'
          data-testid='chat-main-canvas'
          sx={{
            flexGrow: 1,
            minHeight: 0,
            overflowY: 'auto',
            WebkitOverflowScrolling: 'touch',
          }}
        >
          <Box
            sx={{
              maxWidth: 820,
              mx: 'auto',
              width: '100%',
              px: 2, // 16dp horizontal margins
              pt: 2,
              pb: `${dockHeight + 16}px`, // sticky dock height + 16dp breathing room
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
            }}
          >
            {error && (
              <Alert severity='error' onClose={() => setError(null)} sx={{ borderRadius: 3 }}>
                {error}
              </Alert>
            )}

            {/* Chronological proactive notices inside the scrollable canvas (no static top banner) */}
            <PresenceFeed />

            {hasMore && (
              <Button size='small' onClick={() => void loadEarlier()} sx={{ alignSelf: 'center', textTransform: 'none' }}>
                Load earlier messages
              </Button>
            )}

            {messages.length === 0 && !loadingChat && (
              <Bubble sender='assistant' text='Hello. I am Seraph, your personal assistant. Type or tap the microphone to get started.' />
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
                          onSave={() =>
                            editing.text.trim() && void runTurn({ text: editing.text.trim(), editMessageId: msg.id })
                          }
                        />
                      ) : (
                        <Bubble
                          sender={msg.sender}
                          text={msg.text}
                          timestamp={msg.timestamp}
                          status={msg.status}
                          author={msg.author}
                          model={msg.model}
                          provider={msg.provider}
                          lane={msg.lane}
                          latencyMs={msg.latencyMs}
                          jobUpdate={msg.jobUpdate}
                          branch={msg.branch}
                          onVersion={msg.branch && !msg.local ? (id) => void switchVersion(id) : undefined}
                          versionsLocked={busy}
                          onCopy={msg.text ? () => copyText(msg.text) : undefined}
                          onEdit={settled && msg.sender === 'user' ? () => setEditing({ id: msg.id, text: msg.text }) : undefined}
                          onRegenerate={
                            settled && msg.sender === 'assistant'
                              ? () => void runTurn({ text: '', regenerateMessageId: msg.id })
                              : undefined
                          }
                        />
                      )}
                    </Box>
                  </Fade>
                );
              })}

            {/* Live chronological status & multi-step progress card */}
            {((busy && !streaming) || awaitingServer || (busy && turnSteps.length > 0)) && (
              <Fade in>
                <Paper
                  elevation={0}
                  data-testid='live-status-card'
                  sx={{
                    p: 1.75,
                    borderRadius: 3,
                    backgroundColor: 'rgba(15, 23, 42, 0.72)',
                    border: '1px solid rgba(129, 140, 248, 0.28)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 1,
                  }}
                >
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <AutoAwesomeRoundedIcon sx={{ fontSize: 16, color: 'primary.light' }} />
                    <Typography variant='body2' sx={{ fontWeight: 600, color: 'text.primary' }}>
                      {stage ?? 'Thinking…'}
                    </Typography>
                  </Box>
                  {turnSteps.length > 1 && (
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
                      {turnSteps.map((step, i) => (
                        <Chip
                          key={`${step}-${i}`}
                          size='small'
                          label={step}
                          variant={i === turnSteps.length - 1 ? 'filled' : 'outlined'}
                          color={i === turnSteps.length - 1 ? 'primary' : 'default'}
                          sx={{ height: 22, fontSize: '0.72rem' }}
                        />
                      ))}
                    </Box>
                  )}
                  <LinearProgress
                    sx={{
                      height: 2,
                      borderRadius: 1,
                      backgroundColor: 'rgba(129, 140, 248, 0.14)',
                    }}
                  />
                </Paper>
              </Fade>
            )}

            <div ref={messagesEndRef} />
          </Box>
        </Box>

        {/* 4 & 5. Sticky Bottom Chat & Morphing Microphone Dock */}
        {readOnlyChannel ? (
          <Box sx={{ px: 2, py: 1.5, pb: 'max(12px, env(safe-area-inset-bottom))', borderTop: '1px solid', borderColor: 'divider' }}>
            <Alert severity='info' sx={{ maxWidth: 820, mx: 'auto', borderRadius: 3, textTransform: 'none' }}>
              This chat is from {readOnlyChannel}. It is kept here to read; answer it in {readOnlyChannel}.
            </Alert>
          </Box>
        ) : (
          <ChatInputDock
            value={input}
            onChange={setInput}
            onSend={handleSend}
            busy={busy}
            attachedIds={attachedIds}
            artifactTitle={artifactTitle}
            onRemoveAttachment={(id) => setAttachedIds((ids) => ids.filter((i) => i !== id))}
            onOpenAttach={(el) => setAttachAnchor(el)}
            voice={voice}
            onOpenVoiceOrb={() => setOrbOpen(true)}
            onHeightChange={setDockHeight}
          />
        )}

        <Popover
          open={Boolean(attachAnchor)}
          anchorEl={attachAnchor}
          onClose={() => setAttachAnchor(null)}
          anchorOrigin={{ vertical: 'top', horizontal: 'left' }}
          transformOrigin={{ vertical: 'bottom', horizontal: 'left' }}
        >
          <Box sx={{ p: 2, width: 340, maxWidth: 'calc(100vw - 32px)' }}>
            <ArtifactReferencePicker value={attachedIds} onChange={setAttachedIds} />
          </Box>
        </Popover>

        {/* Optional full-screen voice orb when explicitly expanded from the dock or menu */}
        <VoiceFaceOverlay
          open={voice.on && orbOpen}
          faceState={voice.faceState}
          amplitude={voice.level}
          label={voice.label}
          route={voice.route}
          caption={voice.heard || voice.said || undefined}
          captionKind={voice.heard ? 'heard' : 'said'}
          mode={voice.mode}
          canInterrupt={voice.canInterrupt}
          error={voice.error || undefined}
          onClose={() => setOrbOpen(false)}
          onInterrupt={voice.interrupt}
          onPttDown={() => voice.pushToTalk(true)}
          onPttUp={() => voice.pushToTalk(false)}
        />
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
  model?: string;
  provider?: 'primary' | 'secondary' | 'reflex';
  lane?: string;
  latencyMs?: number;
  jobUpdate?: UiMessage['jobUpdate'];
  branch?: ChatMessage['branch'];
  onVersion?: (messageId: string) => void;
  versionsLocked?: boolean;
  onCopy?: () => void;
  onEdit?: () => void;
  onRegenerate?: () => void;
}

const Bubble: React.FC<BubbleProps> = ({
  sender,
  text,
  timestamp,
  status,
  author,
  model,
  provider,
  lane,
  latencyMs,
  jobUpdate,
  branch,
  onVersion,
  versionsLocked,
  onCopy,
  onEdit,
  onRegenerate,
}) => {
  const isUser = sender === 'user';
  const engineBadge = !isUser && (provider || model)
    ? provider === 'reflex'
      ? 'reflex'
      : [model, provider, typeof latencyMs === 'number' ? `${Math.round(latencyMs)}ms` : undefined]
          .filter(Boolean)
          .join(' · ')
    : undefined;
  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: isUser ? 'flex-end' : 'flex-start',
        '&:hover .bubble-actions, &:focus-within .bubble-actions': { opacity: 1 },
      }}
    >
      <Paper
        elevation={0}
        sx={{
          p: 2,
          maxWidth: isUser ? { xs: '88%', sm: '78%' } : '100%',
          width: isUser ? 'auto' : '100%',
          borderRadius: isUser ? '18px 4px 18px 18px' : '4px 18px 18px 18px',
          backgroundColor: isUser ? 'primary.dark' : 'rgba(17, 24, 39, 0.72)',
          backgroundImage: 'none',
          border: '1px solid',
          borderColor: isUser ? 'rgba(165, 180, 252, 0.28)' : 'rgba(255, 255, 255, 0.08)',
          color: isUser ? '#fff' : status === 'error' ? 'error.main' : 'text.primary',
          boxShadow: '0 4px 16px rgba(0, 0, 0, 0.16)',
        }}
      >
        {author && isUser && (
          <Typography variant='caption' sx={{ display: 'block', fontWeight: 700, opacity: 0.85, mb: 0.5 }}>
            {author}
          </Typography>
        )}
        {jobUpdate && !isUser && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.75, flexWrap: 'wrap' }}>
            <Chip
              size='small'
              variant='outlined'
              color={
                jobUpdate.event === 'job.failed'
                  ? 'error'
                  : jobUpdate.event === 'job.needs_input'
                    ? 'warning'
                    : 'success'
              }
              label={
                jobUpdate.event === 'job.needs_input'
                  ? 'Background · Needs input'
                  : jobUpdate.event === 'job.failed'
                    ? 'Background · Failed'
                    : 'Background · Completed'
              }
              sx={{ height: 20, fontSize: '0.68rem' }}
            />
            {jobUpdate.voiceDeferred && (
              <Typography variant='caption' sx={{ fontSize: '0.68rem', opacity: 0.7 }}>
                Voice paused · text only
              </Typography>
            )}
          </Box>
        )}
        {!isUser && status !== 'error' ? (
          <Markdown>{text}</Markdown>
        ) : (
          <Typography variant='body1' sx={{ whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>
            {text}
          </Typography>
        )}
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: isUser ? 'flex-end' : 'space-between',
            gap: 1,
            mt: 1,
            flexWrap: 'wrap',
          }}
        >
          <Typography
            variant='caption'
            sx={{
              opacity: 0.65,
              fontSize: '0.72rem',
            }}
          >
            {status === 'pending' ? 'Writing · ' : status === 'interrupted' ? 'Interrupted · ' : ''}
            {timestamp !== undefined ? new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}
          </Typography>
          {engineBadge && (
            <Typography
              component='span'
              variant='caption'
              title={lane ? `Engine: ${engineBadge} (lane: ${lane})` : `Engine: ${engineBadge}`}
              sx={{
                fontFamily: 'monospace',
                fontSize: '0.68rem',
                px: 0.75,
                py: 0.15,
                borderRadius: 1,
                backgroundColor: provider === 'secondary'
                  ? 'rgba(56, 189, 248, 0.12)'
                  : provider === 'primary'
                    ? 'rgba(167, 139, 250, 0.12)'
                    : 'rgba(148, 163, 184, 0.1)',
                color: provider === 'secondary'
                  ? 'info.light'
                  : provider === 'primary'
                    ? 'primary.light'
                    : 'text.secondary',
                border: '1px solid',
                borderColor: 'rgba(255, 255, 255, 0.08)',
                opacity: 0.85,
              }}
            >
              {engineBadge}
            </Typography>
          )}
        </Box>
      </Paper>

      <Box
        className='bubble-actions'
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.25,
          mt: 0.25,
          opacity: branch ? 1 : 0.4,
          transition: 'opacity 140ms ease',
        }}
      >
        {branch && onVersion && (
          <>
            <IconButton
              size='small'
              aria-label='Previous version'
              disabled={versionsLocked || !branch.prevId}
              onClick={() => branch.prevId && onVersion(branch.prevId)}
            >
              <ChevronLeftRoundedIcon fontSize='small' />
            </IconButton>
            <Typography variant='caption' color='text.secondary' aria-label={`Version ${branch.index + 1} of ${branch.count}`}>
              {branch.index + 1} / {branch.count}
            </Typography>
            <IconButton
              size='small'
              aria-label='Next version'
              disabled={versionsLocked || !branch.nextId}
              onClick={() => branch.nextId && onVersion(branch.nextId)}
            >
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
  );
};

/** The question being edited, in place of its bubble. */
const EditBox: React.FC<{ text: string; onChange: (text: string) => void; onSave: () => void; onCancel: () => void }> = ({
  text,
  onChange,
  onSave,
  onCancel,
}) => (
  <Paper variant='outlined' sx={{ p: 1.5, ml: 'auto', maxWidth: { xs: '100%', sm: '78%' }, borderRadius: 3 }}>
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
