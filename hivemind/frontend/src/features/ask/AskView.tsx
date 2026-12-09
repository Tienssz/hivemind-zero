import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  History,
  Menu,
  Mic,
  MicOff,
  Pin,
  Plus,
  Send,
  ShieldCheck,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import { useModalFocus } from '../../components/ui';
import { useHivemind } from '../../lib/store';
import { apiFetch, apiJson } from '../../lib/api';
import type { ActionProposal, ChatConversation, ChatMessage } from '../../lib/types';

const RenderMarkdown: React.FC<{ text: string }> = ({ text }) => {
  const parts = text.split(/(```[\s\S]*?```)/g);
  return (
    <div className="space-y-2 text-[14.5px] leading-[1.6] text-[#E6E9EF]">
      {parts.map((part, idx) => {
        if (part.startsWith('```') && part.endsWith('```')) {
          const inner = part.slice(3, -3).replace(/^[a-zA-Z0-9_-]+\n/, '');
          return (
            <pre
              key={idx}
              className="p-3 rounded-xl bg-[#090A0D] border border-white/[0.07] overflow-x-auto text-[12.5px] font-mono text-[#CBD5E1]"
            >
              <code>{inner}</code>
            </pre>
          );
        }
        return part.split('\n').map((line, li) => {
          if (!line.trim()) return <div key={`${idx}-${li}`} className="h-1" />;
          const tokens = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
          return (
            <p key={`${idx}-${li}`} className="m-0 break-words">
              {tokens.map((tok, ti) => {
                if (tok.startsWith('**') && tok.endsWith('**')) {
                  return (
                    <strong key={ti} className="font-semibold text-[#F4F6F9]">
                      {tok.slice(2, -2)}
                    </strong>
                  );
                }
                if (tok.startsWith('`') && tok.endsWith('`')) {
                  return (
                    <code
                      key={ti}
                      className="px-1.5 py-0.5 rounded bg-white/[0.07] text-[12.5px] font-mono text-[#F4F6F9]"
                    >
                      {tok.slice(1, -1)}
                    </code>
                  );
                }
                return <React.Fragment key={ti}>{tok}</React.Fragment>;
              })}
            </p>
          );
        });
      })}
    </div>
  );
};

export const AskView: React.FC = () => {
  const { askPrefill, setAskPrefill, speakText, showToast, refreshHueOnly, refreshCinemind } = useHivemind();

  const [conversations, setConversations] = useState<ChatConversation[]>([]);
  const [activeCid, setActiveCid] = useState<string | null>(null);
  const [title, setTitle] = useState('Hivemind');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [historyState, setHistoryState] = useState<'loading' | 'ready' | 'error'>('loading');
  const historyRequest = useRef<AbortController | null>(null);
  const [memberSpeakers, setMemberSpeakers] = useState<string[]>(['Owner', 'Household']);
  const [speaker, setSpeaker] = useState('Owner');
  const [autoSpeak, setAutoSpeak] = useState(false);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamPhase, setStreamPhase] = useState('');
  const [recording, setRecording] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ChatConversation | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const deleting = useRef(false);
  const cancelDeleteButton = useRef<HTMLButtonElement>(null);
  const threadHeading = useRef<HTMLHeadingElement>(null);
  const deleteFallbackFocus = useCallback(() => threadHeading.current ?? undefined, []);
  const deleteDialog = useModalFocus(Boolean(deleteTarget), cancelDeleteButton, deleteFallbackFocus);
  const decidingActions = useRef(new Set<string>());
  const [pendingActions, setPendingActions] = useState<string[]>([]);

  const feedRef = useRef<HTMLDivElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const mediaRecRef = useRef<MediaRecorder | null>(null);

  const loadConversations = async (cidOverride?: string | null, signal?: AbortSignal) => {
    try {
      const d = await apiFetch<{ items?: ChatConversation[]; conversations?: ChatConversation[]; active_id?: string }>(
        '/api/conversations', { signal },
      );
      if (signal?.aborted) return undefined;
      const list = d.items || d.conversations || [];
      setConversations(list);
      const target = cidOverride || activeCid || d.active_id || list[0]?.id || null;
      setActiveCid(target);
      if (target) {
        const cur = list.find(c => c.id === target);
        if (cur) setTitle(cur.title);
      }
      return target;
    } catch {
      return undefined;
    }
  };

  const loadMessages = async (cid?: string | null) => {
    historyRequest.current?.abort();
    const controller = new AbortController();
    historyRequest.current = controller;
    setHistoryState('loading');
    setMessages([]);
    try {
      const q = cid ? `?conversation_id=${encodeURIComponent(cid)}` : '';
      const d = await apiFetch<{ items: ChatMessage[]; conversation?: ChatConversation }>(
        `/api/chat${q}`, { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      setMessages(d.items || []);
      if (d.conversation?.title) setTitle(d.conversation.title);
      setHistoryState('ready');
      window.setTimeout(() => {
        if (!controller.signal.aborted && feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
      }, 30);
    } catch {
      if (!controller.signal.aborted) setHistoryState('error');
    }
  };

  const loadInitialHistory = async () => {
    historyRequest.current?.abort();
    const controller = new AbortController();
    historyRequest.current = controller;
    setHistoryState('loading');
    const cid = await loadConversations(undefined, controller.signal);
    if (controller.signal.aborted) return;
    if (cid === undefined) setHistoryState('error');
    else if (cid) await loadMessages(cid);
    else setHistoryState('ready');
  };

  useEffect(() => {
    void loadInitialHistory();
    apiFetch<{ members?: Array<{ name: string }> }>('/api/members', { cache: 'no-store' })
      .then(res => {
        const names = (res.members || []).map(m => m.name).filter(Boolean);
        if (names.length) {
          const unique = Array.from(new Set([...names, 'Household']));
          setMemberSpeakers(unique);
          setSpeaker(names[0]);
        }
      })
      .catch(() => { /* Keep default speaker list. */ });
    return () => historyRequest.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (askPrefill) {
      setInput(askPrefill);
      setAskPrefill(null);
    }
  }, [askPrefill, setAskPrefill]);

  const handleNewChat = async () => {
    if (streaming) return;
    const d = await apiJson<ChatConversation>('/api/conversations', 'POST', { title: 'New Chat' });
    historyRequest.current?.abort();
    setActiveCid(d.id);
    setTitle(d.title);
    setMessages([]);
    setHistoryState('ready');
    setDrawerOpen(false);
    await loadConversations(d.id);
  };

  const handleSelectConv = async (cid: string) => {
    if (streaming) return;
    setActiveCid(cid);
    setTitle(conversations.find(conversation => conversation.id === cid)?.title || 'Hivemind');
    setDrawerOpen(false);
    await loadMessages(cid);
  };

  const dismissDelete = () => {
    if (!deleting.current) setDeleteTarget(null);
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting.current || streaming) return;
    const { id } = deleteTarget;
    deleting.current = true;
    setDeleteBusy(true);
    setDeleteError('');
    try {
      await apiFetch('/api/conversations/' + encodeURIComponent(id), { method: 'DELETE' });
      const remaining = conversations.filter(conversation => conversation.id !== id);
      setConversations(remaining);
      if (activeCid === id) {
        const next = remaining[0];
        historyRequest.current?.abort();
        setActiveCid(next?.id ?? null);
        setTitle(next?.title ?? 'Hivemind');
        setMessages([]);
        if (next) void loadMessages(next.id);
        else setHistoryState('ready');
      }
      setDrawerOpen(false);
      setDeleteTarget(null);
      showToast('Conversation deleted', 'ok');
    } catch {
      setDeleteError('Couldn’t delete this conversation. Try again.');
    } finally {
      deleting.current = false;
      setDeleteBusy(false);
    }
  };

  const handleActionDecision = async (actionId: string, decision: 'confirm' | 'cancel') => {
    if (decidingActions.current.has(actionId)) return;
    decidingActions.current.add(actionId);
    setPendingActions(previous => [...previous, actionId]);
    try {
      const res = await apiJson<ActionProposal>(`/api/chat/actions/${encodeURIComponent(actionId)}/${decision}`, 'POST');
      if (res.id !== actionId) throw new Error('The action result did not match the proposal. Refresh the conversation.');
      setMessages(prev => prev.map(m => m.proposal?.id === actionId ? { ...m, proposal: res } : m));
      if (decision === 'confirm') {
        if (res.tool === 'climate.set') {
          showToast('Climate request sent to Home Assistant', 'ok');
        } else {
          showToast('Action executed', 'ok');
          void refreshHueOnly();
          void refreshCinemind();
        }
      } else {
        showToast('Action cancelled', 'info');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Action update failed', 'bad');
    } finally {
      decidingActions.current.delete(actionId);
      setPendingActions(previous => previous.filter(id => id !== actionId));
    }
  };

  const sendMessage = async (overrideText?: string) => {
    const msg = (overrideText ?? input).trim();
    if (!msg || streaming || historyState !== 'ready') return;
    if (!overrideText) setInput('');

    setStreaming(true);
    setStreamPhase('Recalling memory...');

    const userMsg: ChatMessage = { role: 'user', content: msg };
    const assistantPlaceholder: ChatMessage = { role: 'assistant', content: '', tier: 'L1', engine: 'Thinking' };
    setMessages(prev => [...prev, userMsg, assistantPlaceholder]);

    const scrollBottom = () => {
      if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
    };
    window.setTimeout(scrollBottom, 20);

    try {
      const resp = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hivemind': '1' },
        body: JSON.stringify({
          message: msg,
          speaker,
          auto_route: true,
          conversation_id: activeCid,
        }),
      });
      if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);

      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let curEv = 'message';
      let accumText = '';
      let pendingProp: ActionProposal | null = null;
      let doneData: (ChatMessage & { conversation_id?: string; reply?: string }) | null = null;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trimEnd();
          if (line.startsWith('event:')) {
            curEv = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const payload = JSON.parse(line.slice(5).trim() || '{}');
            if (curEv === 'status') setStreamPhase(payload.text || 'Thinking...');
            else if (curEv === 'route') setStreamPhase(payload.tier === 'L2' ? `Escalating · ${payload.engine}` : payload.engine || 'Local');
            else if (curEv === 'action_proposal') {
              pendingProp = payload as ActionProposal;
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], proposal: pendingProp };
                return copy;
              });
            } else if (curEv === 'delta') {
              accumText += payload.text || '';
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], content: accumText };
                return copy;
              });
              scrollBottom();
            } else if (curEv === 'done') {
              doneData = payload;
            }
          }
        }
      }

      if (doneData) {
        if (doneData.conversation_id) setActiveCid(doneData.conversation_id);
        setMessages(prev => {
          const copy = [...prev];
          copy[copy.length - 1] = {
            role: 'assistant',
            content: doneData!.reply || accumText,
            tier: doneData!.tier,
            engine: doneData!.engine,
            latency_ms: doneData!.latency_ms,
            recalled: doneData!.recalled,
            proposal: pendingProp,
          };
          return copy;
        });
        if (autoSpeak && (doneData.reply || accumText)) {
          void speakText(doneData.reply || accumText);
        }
        await loadConversations(doneData.conversation_id);
      }
    } catch (e) {
      const msgErr = e instanceof Error ? e.message : 'Chat stream failed';
      showToast(msgErr, 'bad');
      setMessages(prev => {
        const copy = [...prev];
        copy[copy.length - 1] = { role: 'assistant', content: `Request failed: ${msgErr}` };
        return copy;
      });
    } finally {
      setStreaming(false);
      setStreamPhase('');
    }
  };

  const handlePhotoUpload = async (file?: File | null) => {
    if (!file || streaming || historyState !== 'ready') return;
    const fd = new FormData();
    fd.append('file', file);
    if (activeCid) fd.append('conversation_id', activeCid);
    setStreaming(true);
    setStreamPhase('Inspecting photo locally...');
    try {
      const res = await apiFetch<{ conversation_id?: string; reply: string; model: string }>('/api/vision', {
        method: 'POST',
        body: fd,
      });
      await loadMessages(res.conversation_id || activeCid);
      if (autoSpeak && res.reply) void speakText(res.reply);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Vision failed', 'bad');
    } finally {
      setStreaming(false);
      setStreamPhase('');
    }
  };

  const toggleMic = async () => {
    if (recording && mediaRecRef.current) {
      mediaRecRef.current.stop();
      setRecording(false);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      const chunks: BlobPart[] = [];
      rec.ondataavailable = ev => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };
      rec.onstop = async () => {
        stream.getTracks().forEach(t => t.stop());
        const fd = new FormData();
        fd.append('file', new Blob(chunks, { type: 'audio/webm' }), 'voice.webm');
        try {
          const d = await apiFetch<{ text?: string }>('/api/voice/transcribe', { method: 'POST', body: fd });
          if (d.text) {
            setInput(d.text);
            void sendMessage(d.text);
          }
        } catch {
          showToast('Voice transcription failed', 'warn');
        }
      };
      mediaRecRef.current = rec;
      rec.start();
      setRecording(true);
    } catch {
      showToast('Microphone access unavailable', 'warn');
    }
  };

  const pinMemory = async (text: string) => {
    try {
      const d = await apiJson<{ id: number }>('/api/vault/memories', 'POST', {
        title: text.slice(0, 68),
        content: text,
        category: 'general',
        importance: 4,
      });
      showToast(`Pinned to Memory (#${d.id})`, 'ok');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Pin failed', 'bad');
    }
  };

  const convList = (
    <div className="flex flex-col h-full">
      <button
        type="button"
        disabled={streaming}
        onClick={() => void handleNewChat()}
        className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-xl bg-[#1E222D] hover:bg-white/[0.12] text-[13px] font-medium text-[#F4F6F9] transition-colors cursor-pointer"
      >
        <Plus className="w-4 h-4" />
        <span>New Thread</span>
      </button>
      <div className="mt-3 flex-1 overflow-y-auto space-y-1">
        {conversations.length === 0 ? (
          <div className="px-3 py-6 text-center text-[12px] text-[#9097A6]">No conversations yet</div>
        ) : (
          conversations.map(c => (
            <div
              key={c.id}
              className={`group flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-[13px] cursor-pointer transition-colors ${
                c.id === activeCid
                  ? 'bg-[#161921] text-[#F4F6F9] border border-white/[0.08]'
                  : 'text-[#9097A6] hover:text-[#F4F6F9] hover:bg-white/[0.03]'
              }`}
            >
              <button
                type="button"
                aria-current={c.id === activeCid ? 'true' : undefined}
                disabled={streaming}
                onClick={() => void handleSelectConv(c.id)}
                className="flex-1 min-w-0 truncate text-left focus-visible:outline-2 focus-visible:outline-[#38BDF8]"
              >
                {c.title}
              </button>
              <button
                type="button"
                disabled={streaming}
                onClick={event => {
                  event.currentTarget.focus();
                  setDeleteError('');
                  setDeleteTarget(c);
                }}
                aria-label={'Delete conversation: ' + c.title}
                className="w-8 h-8 shrink-0 rounded-lg grid place-items-center text-[#9097A6] hover:text-[#FF453A] focus-visible:outline-2 focus-visible:outline-[#38BDF8] cursor-pointer disabled:opacity-35"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );

  return (
    <div className="flex gap-5 h-[calc(100vh-140px)] md:h-[calc(100vh-72px)]">
      {deleteTarget && (
        <dialog
          ref={deleteDialog}
          aria-labelledby="ask-delete-title"
          aria-describedby="ask-delete-description"
          onCancel={event => { event.preventDefault(); dismissDelete(); }}
          className="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl border border-white/[0.12] bg-[#101217] p-5 text-[#F4F6F9] shadow-2xl backdrop:bg-black/65"
        >
          <h2 id="ask-delete-title" className="text-base font-semibold">Delete this conversation?</h2>
          <p id="ask-delete-description" className="mt-2 break-words text-sm text-[#9097A6]">
            “{deleteTarget.title}” and its messages will be permanently deleted.
          </p>
          <p role="status" className="mt-2 text-sm text-[#F4F6F9]">
            {deleteBusy ? 'Deleting…' : deleteError}
          </p>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <button type="button" ref={cancelDeleteButton} onClick={dismissDelete} aria-disabled={deleteBusy}
              className="min-h-11 rounded-lg bg-[#1E222D] px-4 text-sm focus-visible:outline-2 focus-visible:outline-[#38BDF8] aria-disabled:opacity-50">
              Cancel
            </button>
            <button type="button" onClick={() => void confirmDelete()} aria-disabled={deleteBusy}
              className="min-h-11 rounded-lg bg-[#FF453A] px-4 text-sm font-medium text-[#090A0D] focus-visible:outline-2 focus-visible:outline-[#38BDF8] aria-disabled:opacity-50">
              Delete conversation
            </button>
          </div>
        </dialog>
      )}

      <aside className="hidden lg:block w-60 shrink-0 rounded-2xl bg-[#101217] border border-white/[0.07] p-3">
        {convList}
      </aside>

      {drawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-black/65" onClick={() => setDrawerOpen(false)} />
          <aside className="relative z-10 w-72 bg-[#101217] border-r border-white/[0.08] p-4 flex flex-col">
            <div className="flex items-center justify-between mb-3">
              <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[#F4F6F9]">
                <History className="w-4 h-4" />
                Threads
              </span>
              <button type="button" onClick={() => setDrawerOpen(false)} className="text-[#9097A6]">
                <X className="w-4 h-4" />
              </button>
            </div>
            {convList}
          </aside>
        </div>
      )}

      <div className="flex-1 min-w-0 flex flex-col rounded-2xl bg-[#101217] border border-white/[0.07] overflow-hidden">
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3 border-b border-white/[0.06]">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="lg:hidden w-8 h-8 rounded-lg flex items-center justify-center bg-[#161921] text-[#9097A6]"
              aria-label="Open conversations"
            >
              <Menu className="w-4 h-4" />
            </button>
            <h1 ref={threadHeading} tabIndex={-1} className="text-[15px] font-semibold text-[#F4F6F9] truncate">{title}</h1>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <div className="relative">
              <select
                value={speaker}
                onChange={e => setSpeaker(e.target.value)}
                aria-label="Speaker"
                className="appearance-none pl-2.5 pr-7 py-1 rounded-lg bg-[#161921] border border-white/[0.08] text-[12px] text-[#F4F6F9] outline-none cursor-pointer"
              >
                {memberSpeakers.map(name => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-[#9097A6] pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" />
            </div>

            <button
              type="button"
              onClick={() => setAutoSpeak(v => !v)}
              aria-pressed={autoSpeak}
              className={`hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[12px] border transition-colors cursor-pointer ${
                autoSpeak
                  ? 'bg-[#1E222D] border-[#38BDF8]/50 text-[#F4F6F9]'
                  : 'bg-[#161921] border-white/[0.09] text-[#F4F6F9]/80 hover:text-[#F4F6F9]'
              }`}
            >
              <Volume2 className="w-3.5 h-3.5" />
              <span>Auto-Voice</span>
            </button>
          </div>
        </div>

        <div ref={feedRef} className="flex-1 overflow-y-auto px-4 sm:px-6 py-5">
          <div className="max-w-3xl mx-auto space-y-5">
            {historyState !== 'ready' ? (
              <div className="py-16 text-center text-[13.5px] text-[#9097A6]">
                <p role="status">
                  {historyState === 'loading'
                    ? (activeCid ? 'Loading thread…' : 'Loading conversations…')
                    : (activeCid ? 'Couldn’t load this thread' : 'Couldn’t load conversations')}
                </p>
                {historyState === 'error' && (
                  <button type="button" className="mt-2 underline"
                    onClick={() => void (activeCid ? loadMessages(activeCid) : loadInitialHistory())}>
                    Retry
                  </button>
                )}
              </div>
            ) : messages.length === 0 ? (
              <div className="py-10 sm:py-14 space-y-6">
                <div className="text-center space-y-1.5">
                  <h2 className="text-[16px] font-semibold text-[#F4F6F9]">2-Tier Smart-Home Assistant</h2>
                  <p className="text-[13px] text-[#9097A6] max-w-xl mx-auto">
                    Combines your live home telemetry, saved memories, and linked member accounts — answering fast locally or escalating automatically to your linked cloud AI.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-2xl mx-auto text-left">
                  <div className="rounded-xl border border-white/[0.07] bg-[#0B0C10]/70 p-3.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-[#38BDF8]">Live Home &amp; Linked Accounts</div>
                    <p className="mt-1 text-[12.5px] text-[#9097A6] leading-relaxed">
                      Reads real-time rooms, sensors, climate, Memory Vault facts, and linked Google Calendar, Spotify, or Steam feeds per member.
                    </p>
                  </div>
                  <div className="rounded-xl border border-white/[0.07] bg-[#0B0C10]/70 p-3.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-[#30D158]">Local First &rarr; Smart Escalation</div>
                    <p className="mt-1 text-[12.5px] text-[#9097A6] leading-relaxed">
                      Routes quick commands locally via Ollama or escalates deeper planning to your linked Codex, Gemini, or Antigravity account (no GPU required).
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap justify-center gap-2 max-w-2xl mx-auto">
                  {[
                    'Summarize today across my linked accounts & house status',
                    '/status',
                    'Turn on the living room lights at 40%',
                    '/remember ',
                  ].map(chip => (
                    <button
                      key={chip}
                      type="button"
                      onClick={() => {
                        if (chip.endsWith(' ')) setInput(chip);
                        else void sendMessage(chip);
                      }}
                      className="px-3.5 py-1.5 rounded-full bg-[#161921] border border-white/[0.08] text-[12.5px] text-[#9097A6] hover:text-[#F4F6F9] hover:border-white/[0.16] transition-colors cursor-pointer"
                    >
                      {chip.trim()}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m, idx) => (
                <div key={idx} className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}>
                  <div
                    className={`group max-w-[88%] sm:max-w-[82%] rounded-2xl px-4 py-3 ${
                      m.role === 'user'
                        ? 'bg-[#1E222D] text-[#F4F6F9]'
                        : 'bg-[#161921] border border-white/[0.06] text-[#F4F6F9]'
                    }`}
                  >
                    {m.content ? (
                      <RenderMarkdown text={m.content} />
                    ) : (
                      <span className="text-[13px] text-[#9097A6]">{streamPhase || 'Thinking...'}</span>
                    )}

                    {m.role === 'assistant' && m.content && (
                      <div className="mt-2.5 pt-2 border-t border-white/[0.05] flex items-center justify-between gap-4 text-[11px] text-[#9097A6] tabular-nums">
                        <span>
                          {[m.tier, m.engine, m.latency_ms ? `${(m.latency_ms / 1000).toFixed(1)}s` : null]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                        <span className="flex items-center gap-2 opacity-80 group-hover:opacity-100">
                          <button
                            type="button"
                            onClick={() => void speakText(m.content)}
                            title="Speak"
                            className="hover:text-[#F4F6F9] cursor-pointer"
                          >
                            <Volume2 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void pinMemory(m.content)}
                            title="Pin to Memory"
                            className="hover:text-[#F4F6F9] cursor-pointer"
                          >
                            <Pin className="w-3.5 h-3.5" />
                          </button>
                        </span>
                      </div>
                    )}
                  </div>

                  {m.proposal && (
                    <div className="mt-2.5 w-full max-w-md rounded-2xl bg-[#161921] border border-[#38BDF8]/30 p-3.5">
                      <div className="flex items-center justify-between gap-2 text-[11.5px] text-[#9097A6] mb-1.5">
                        <span className="inline-flex items-center gap-1.5 font-medium text-[#38BDF8]">
                          <ShieldCheck className="w-3.5 h-3.5" />
                          Confirm Action · {m.proposal.tool}
                        </span>
                        <span className="uppercase tracking-wider">{m.proposal.status}</span>
                      </div>
                      <div className="text-[13.5px] font-medium text-[#F4F6F9] mb-2">{m.proposal.summary}</div>
                      {m.proposal.status === 'pending' && (
                        <div className="flex items-center gap-2 mt-2">
                          <button
                            type="button"
                            disabled={pendingActions.includes(m.proposal.id)}
                            onClick={() => void handleActionDecision(m.proposal!.id, 'confirm')}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#F4F6F9] text-[#090A0D] text-[12px] font-medium hover:bg-white cursor-pointer"
                          >
                            <Check className="w-3.5 h-3.5" />
                            <span>Confirm</span>
                          </button>
                          <button
                            type="button"
                            disabled={pendingActions.includes(m.proposal.id)}
                            onClick={() => void handleActionDecision(m.proposal!.id, 'cancel')}
                            className="px-3 py-1.5 rounded-lg bg-[#1E222D] text-[#9097A6] hover:text-[#F4F6F9] text-[12px] cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>

        <div className="p-3 sm:p-4 border-t border-white/[0.06] bg-[#101217]">
          <div className="max-w-3xl mx-auto flex items-center gap-2 rounded-2xl bg-[#090A0D] border border-white/[0.09] px-3 py-2 focus-within:border-white/[0.22] transition-colors">
            <input
              ref={photoInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={e => void handlePhotoUpload(e.target.files?.[0])}
            />
            <button
              type="button"
              disabled={streaming || historyState !== 'ready'}
              onClick={() => photoInputRef.current?.click()}
              aria-label="Upload photo"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-[#9097A6] hover:text-[#F4F6F9] hover:bg-white/[0.06] cursor-pointer shrink-0"
            >
              <Camera className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={!recording && (streaming || historyState !== 'ready')}
              onClick={() => void toggleMic()}
              aria-label="Voice input"
              className={`w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer shrink-0 ${
                recording ? 'bg-[#FF453A]/20 text-[#FF453A]' : 'text-[#9097A6] hover:text-[#F4F6F9] hover:bg-white/[0.06]'
              }`}
            >
              {recording ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
            <input
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void sendMessage();
                }
              }}
              placeholder="Ask anything or control your home..."
              className="flex-1 min-w-0 bg-transparent text-[14px] text-[#F4F6F9] placeholder-[#9097A6] rounded-sm"
            />
            <button
              type="button"
              disabled={streaming || historyState !== 'ready' || !input.trim()}
              onClick={() => void sendMessage()}
              aria-label="Send"
              className="w-8 h-8 rounded-xl flex items-center justify-center bg-[#F4F6F9] text-[#090A0D] hover:bg-white disabled:opacity-35 transition-opacity cursor-pointer shrink-0"
            >
              <Send className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
