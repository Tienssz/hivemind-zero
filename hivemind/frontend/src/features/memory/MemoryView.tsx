import React, { useId, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Plus, Search, Sparkles, Trash2, Upload } from 'lucide-react';
import { useHivemind } from '../../lib/store';
import { apiFetch, apiJson } from '../../lib/api';
import { SegmentedTabs, SegmentPanel, Sheet } from '../../components/ui';
import type { GraphRelation, VaultMemory } from '../../lib/types';

const CANONICAL_CATS = ['all', 'household', 'hardware', 'project', 'preference', 'work', 'reference', 'general'];

function humanizeRel(rel: string): string {
  return rel.replace(/_/g, ' ');
}

function classifyEntityGroup(r: GraphRelation): string {
  const s = `${r.src} ${r.dst} ${r.src_kind || ''} ${r.dst_kind || ''}`.toLowerCase();
  if (/backyard|hue|light|hallway|bedroom 2|office|guest_room|roof_terrace|guardian|doorbell|homebase|floor/.test(s)) {
    return 'Smart Home & Lighting';
  }
  if (/owner|partner|pet|homecity|wedding|home/.test(s)) {
    return 'Household & People';
  }
  if (/quadro|precision|gpu|u7-|unifi|router|ap|wifi|ssid|tv|samsung|192\.168/.test(s)) {
    return 'Hardware & Network';
  }
  return 'Services & Projects';
}

export const MemoryView: React.FC = () => {
  const tabsId = useId();
  const { memorySubTab, setMemorySubTab, showToast } = useHivemind();

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [stats, setStats] = useState<{
    active?: number;
    graph_entities?: number;
    graph_relations?: number;
    categories?: Record<string, number>;
  }>({});
  const [memories, setMemories] = useState<VaultMemory[]>([]);
  const [memoryRevision, setMemoryRevision] = useState(0);
  const [memoryState, setMemoryState] = useState<'loading' | 'ready' | 'error'>('loading');
  const flushMemorySearch = useRef<(() => void) | null>(null);
  const [addMemOpen, setAddMemOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newCat, setNewCat] = useState('household');
  const [newImp, setNewImp] = useState(4);

  const [importOpen, setImportOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [imports, setImports] = useState<Array<{ id: number; status: string; filename?: string; detail?: string }>>([]);

  const [graphQ, setGraphQ] = useState('');
  const [graphRevision, setGraphRevision] = useState(0);
  const [relations, setRelations] = useState<GraphRelation[]>([]);
  const [addFactOpen, setAddFactOpen] = useState(false);
  const [factSrc, setFactSrc] = useState('');
  const [factRel, setFactRel] = useState('');
  const [factDst, setFactDst] = useState('');

  const [soul, setSoul] = useState('');
  const [soulDirty, setSoulDirty] = useState(false);
  const [soulHistory, setSoulHistory] = useState<Array<{ name: string; size: number }>>([]);
  const [skills, setSkills] = useState<Array<{ name: string; title?: string; bytes: number }>>([]);
  const [openSkill, setOpenSkill] = useState<{ name: string; content: string } | null>(null);

  const loadIdentityAndSkills = async () => {
    try {
      const [s, sk] = await Promise.all([
        apiFetch<{ content: string; history: Array<{ name: string; size: number }> }>('/api/soul'),
        apiFetch<{ items: Array<{ name: string; title?: string; bytes: number }> }>('/api/skills'),
      ]);
      if (!soulDirty) setSoul(s.content || '');
      setSoulHistory(s.history || []);
      setSkills(sk.items || []);
    } catch {
      // ignore
    }
  };

  const loadImports = async () => {
    try {
      const d = await apiFetch<{ items: typeof imports }>('/api/vault/imports');
      setImports(d.items || []);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void apiFetch<typeof stats>('/api/vault/stats', { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setStats(data); })
      .catch(() => { /* Keep the last known counts. */ });
    return () => controller.abort();
  }, [memoryRevision]);

  useEffect(() => {
    if (memorySubTab !== 'memories') return;
    const controller = new AbortController();
    setMemoryState('loading');
    const run = async () => {
      if (flushMemorySearch.current !== run) return;
      window.clearTimeout(timer);
      flushMemorySearch.current = null;
      try {
        const path = query.trim()
          ? `/api/vault/search?q=${encodeURIComponent(query.trim())}&category=${encodeURIComponent(category)}&limit=30`
          : `/api/vault/memories?category=${encodeURIComponent(category)}&limit=50`;
        const list = await apiFetch<{ items: VaultMemory[] }>(path, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setMemories(list.items || []);
        setMemoryState('ready');
      } catch {
        if (!controller.signal.aborted) setMemoryState('error');
      }
    };
    const timer = window.setTimeout(run, 180);
    flushMemorySearch.current = run;
    return () => {
      window.clearTimeout(timer);
      if (flushMemorySearch.current === run) flushMemorySearch.current = null;
      controller.abort();
    };
  }, [query, category, memorySubTab, memoryRevision]);

  // A short typing pause saves reads; cleanup invalidates the old query even if it completes late.
  useEffect(() => {
    if (memorySubTab !== 'graph') return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const d = await apiFetch<{ relations: GraphRelation[] }>(
          `/api/vault/graph?q=${encodeURIComponent(graphQ)}`,
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) setRelations(d.relations || []);
      } catch {
        // Keep the previous results on a transient failure.
      }
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [memorySubTab, graphQ, graphRevision]);

  useEffect(() => {
    if (memorySubTab === 'identity') void loadIdentityAndSkills();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memorySubTab]);

  // Group relations into semantic domain clusters
  const groupedRelations = useMemo(() => {
    const buckets: Record<string, Record<string, GraphRelation[]>> = {};
    for (const r of relations) {
      const dom = classifyEntityGroup(r);
      if (!buckets[dom]) buckets[dom] = {};
      if (!buckets[dom][r.src]) buckets[dom][r.src] = [];
      buckets[dom][r.src].push(r);
    }
    return buckets;
  }, [relations]);

  const handleSaveMemory = async () => {
    if (!newTitle.trim() || !newContent.trim()) return;
    await apiJson('/api/vault/memories', 'POST', {
      title: newTitle.trim(),
      content: newContent.trim(),
      category: newCat,
      importance: newImp,
    });
    setNewTitle('');
    setNewContent('');
    setAddMemOpen(false);
    showToast('Memory saved', 'ok');
    setMemoryRevision(revision => revision + 1);
  };

  const handleArchiveMemory = async (id: number) => {
    await apiFetch(`/api/vault/memories/${id}`, { method: 'DELETE' });
    showToast('Memory archived', 'info');
    setMemoryRevision(revision => revision + 1);
  };

  const handleAddFact = async () => {
    if (!factSrc.trim() || !factRel.trim() || !factDst.trim()) return;
    await apiJson('/api/vault/graph/fact', 'POST', {
      src: factSrc.trim(),
      rel: factRel.trim(),
      dst: factDst.trim(),
      source: 'manual',
    });
    setFactSrc('');
    setFactRel('');
    setFactDst('');
    setAddFactOpen(false);
    showToast('Fact added to graph', 'ok');
    setGraphRevision(revision => revision + 1);
  };

  const handleSaveSoul = async () => {
    await apiJson('/api/soul', 'PUT', { content: soul });
    setSoulDirty(false);
    showToast('SOUL.md saved', 'ok');
    await loadIdentityAndSkills();
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight text-[#F4F6F9]">Memory</h1>
          <p className="text-[13px] text-[#9097A6] tabular-nums mt-0.5">
            {stats.active ?? '-'} active memories · {stats.graph_entities ?? 0} graph entities · {stats.graph_relations ?? 0} relations
          </p>
        </div>

        <div className="max-w-full overflow-x-auto">
          <SegmentedTabs
            id={tabsId}
            label="Memory sections"
            value={memorySubTab}
            onChange={setMemorySubTab}
            options={[
              { value: 'memories', label: 'Memories' },
              { value: 'graph', label: 'Knowledge Graph' },
              { value: 'identity', label: 'Identity & Skills' },
            ]}
          />
        </div>
      </div>

      {/* MEMORIES */}
      <SegmentPanel group={tabsId} name="memories" active={memorySubTab === 'memories'}>{() => (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-1 min-w-[240px] px-3.5 py-2 rounded-xl bg-[#101217] border border-white/[0.08] focus-within:border-white/[0.2]">
              <Search className="w-4 h-4 text-[#9097A6] shrink-0" />
              <input
                value={query}
                onChange={e => setQuery(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) flushMemorySearch.current?.();
                }}
                aria-label="Search memories"
                placeholder="Type to search memories (auto-updates)..."
                className="w-full bg-transparent text-[13.5px] text-[#F4F6F9] placeholder-[#9097A6] rounded-sm"
              />
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setImportOpen(true);
                  void loadImports();
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#161921] border border-white/[0.08] text-[12.5px] text-[#9097A6] hover:text-[#F4F6F9] cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Import</span>
              </button>
              <button
                type="button"
                onClick={() => setAddMemOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#F4F6F9] text-[#090A0D] text-[12.5px] font-medium hover:bg-white cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Remember</span>
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {CANONICAL_CATS.map(c => (
              <button
                key={c}
                type="button"
                onClick={() => setCategory(c)}
                className={`px-3 py-1 rounded-full text-[12px] font-medium capitalize transition-colors cursor-pointer ${
                  category === c
                    ? 'bg-[#1E222D] text-[#F4F6F9] border border-white/[0.14]'
                    : 'bg-[#101217] text-[#9097A6] border border-white/[0.06] hover:text-[#F4F6F9]'
                }`}
              >
                {c}
                {c !== 'all' && stats.categories?.[c] !== undefined ? ` (${stats.categories[c]})` : ''}
              </button>
            ))}
          </div>

          <div role="status" className="text-[13px] text-[#9097A6]">
            {memoryState === 'loading' && 'Loading memories…'}
            {memoryState === 'error' && (
              <>
                <span>Couldn’t load memories</span>
                {memories.length > 0 && <span> · Showing previous results</span>}
                <button type="button" className="ml-2 underline"
                  onClick={() => setMemoryRevision(revision => revision + 1)}>Retry</button>
              </>
            )}
            {memoryState === 'ready' && !memories.length &&
              (query.trim() || category !== 'all' ? 'No matching memories' : 'No memories yet')}
          </div>
          <div className="space-y-2.5" aria-busy={memoryState === 'loading'}>
            {memories.map(m => (
              <div
                key={m.id}
                className="p-4 rounded-2xl bg-[#101217] border border-white/[0.07] hover:border-white/[0.12] transition-colors overflow-hidden"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="px-2 py-0.5 rounded-md bg-white/[0.06] text-[11px] uppercase tracking-wider text-[#9097A6]">
                        {m.category}
                      </span>
                      <h3 className="text-[14px] font-medium text-[#F4F6F9] break-words [overflow-wrap:anywhere]">{m.title}</h3>
                    </div>
                    <p className="text-[13px] text-[#9097A6] mt-1.5 leading-relaxed break-words [overflow-wrap:anywhere]">{m.content}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleArchiveMemory(m.id)}
                    title="Archive memory"
                    className="p-1.5 rounded-lg text-[#9097A6] hover:text-[#FF453A] hover:bg-white/[0.06] transition-colors shrink-0 cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
                <div className="mt-2.5 flex items-center gap-2 text-[11.5px] text-[#9097A6]/80 tabular-nums">
                  <span>#{m.id}</span>
                  <span>·</span>
                  <span>Importance {m.importance}/5</span>
                  <span>·</span>
                  <span>{m.source}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}</SegmentPanel>

      {/* ENTITY-GROUPED KNOWLEDGE GRAPH */}
      <SegmentPanel group={tabsId} name="graph" active={memorySubTab === 'graph'}>{() => (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-1 min-w-[240px] px-3.5 py-2 rounded-xl bg-[#101217] border border-white/[0.08]">
              <Search className="w-4 h-4 text-[#9097A6] shrink-0" />
              <input
                value={graphQ}
                onChange={e => setGraphQ(e.target.value)}
                aria-label="Filter entities or relations"
                placeholder="Filter entities or relations (Backyard, CineMind, Pet, GPU)..."
                className="w-full bg-transparent text-[13.5px] text-[#F4F6F9] placeholder-[#9097A6] rounded-sm"
              />
            </div>
            <button
              type="button"
              onClick={() => setAddFactOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#F4F6F9] text-[#090A0D] text-[12.5px] font-medium hover:bg-white cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Fact</span>
            </button>
          </div>

          <div className="space-y-5">
            {Object.entries(groupedRelations).map(([domainName, entitiesMap]) => (
              <div key={domainName} className="space-y-2.5">
                <h2 className="text-[12px] font-semibold uppercase tracking-wider text-[#9097A6]">{domainName}</h2>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {Object.entries(entitiesMap).map(([entityName, rels]) => (
                    <div key={entityName} className="min-w-0 rounded-2xl bg-[#101217] border border-white/[0.07] p-4 space-y-2 overflow-hidden">
                      <div className="text-[14px] font-semibold text-[#F4F6F9] break-words [overflow-wrap:anywhere]">{entityName}</div>
                      <div className="divide-y divide-white/[0.05]">
                        {rels.map(rel => (
                          <div key={rel.id} className="py-1.5 flex items-center justify-between gap-3 text-[12.5px]">
                            <span className="text-[#9097A6] min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                              <span>{humanizeRel(rel.rel)}</span>{' '}
                              <span className="text-[#F4F6F9] font-medium">{rel.dst}</span>
                            </span>
                            <button
                              type="button"
                              onClick={async () => {
                                await apiFetch(`/api/vault/graph/${rel.id}`, { method: 'DELETE' });
                                showToast('Relation removed', 'info');
                                setGraphRevision(revision => revision + 1);
                              }}
                              aria-label="Remove relation"
                              className="p-1 rounded text-[#9097A6]/70 hover:text-[#FF453A] shrink-0 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}</SegmentPanel>

      {/* IDENTITY & SKILLS */}
      <SegmentPanel group={tabsId} name="identity" active={memorySubTab === 'identity'}>{() => (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <div className="lg:col-span-7 rounded-2xl bg-[#101217] border border-white/[0.07] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-[15px] font-semibold text-[#F4F6F9]">SOUL.md</h2>
                <p className="text-[12px] text-[#9097A6]">
                  {soulDirty ? 'Unsaved edits' : 'Synced across Ask and Sleep Cycle'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleSaveSoul()}
                className="px-3.5 py-1.5 rounded-lg bg-[#F4F6F9] text-[#090A0D] text-[12.5px] font-medium hover:bg-white cursor-pointer"
              >
                Save Identity
              </button>
            </div>
            <textarea
              value={soul}
              onChange={e => {
                setSoul(e.target.value);
                setSoulDirty(true);
              }}
              className="w-full h-80 p-3.5 rounded-xl bg-[#090A0D] border border-white/[0.08] font-mono text-[12.5px] text-[#E6E9EF] outline-none resize-none"
            />
            {soulHistory.length > 0 && (
              <div className="pt-2 border-t border-white/[0.06] space-y-1.5">
                <div className="text-[11px] uppercase tracking-wider text-[#9097A6]">Revisions</div>
                <div className="flex flex-wrap gap-2">
                  {soulHistory.slice(0, 4).map(h => (
                    <button
                      key={h.name}
                      type="button"
                      onClick={async () => {
                        const d = await apiFetch<{ content: string }>(`/api/soul/history/${encodeURIComponent(h.name)}`);
                        setSoul(d.content || '');
                        setSoulDirty(true);
                        showToast(`Loaded snapshot ${h.name}`, 'info');
                      }}
                      className="px-2.5 py-1 rounded-lg bg-[#161921] border border-white/[0.07] text-[11.5px] text-[#9097A6] hover:text-[#F4F6F9] cursor-pointer"
                    >
                      {h.name.replace('SOUL-', '').replace('.md', '')}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="lg:col-span-5 rounded-2xl bg-[#101217] border border-white/[0.07] p-5">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-[15px] font-semibold text-[#F4F6F9]">Skills Library</h2>
              <button
                type="button"
                onClick={async () => {
                  await apiJson('/api/sleep/run', 'POST');
                  showToast('Sleep cycle complete', 'ok');
                }}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#161921] border border-white/[0.08] text-[12px] text-[#9097A6] hover:text-[#F4F6F9] cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Sleep Cycle</span>
              </button>
            </div>
            <div className="space-y-2">
              {skills.map(sk => (
                <button
                  key={sk.name}
                  type="button"
                  onClick={async () => {
                    const d = await apiFetch<{ content: string }>(`/api/skills/${encodeURIComponent(sk.name)}`);
                    setOpenSkill({ name: sk.title || sk.name, content: d.content || '' });
                  }}
                  className="w-full flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.07] hover:border-white/[0.15] text-left cursor-pointer"
                >
                  <span className="inline-flex items-center gap-2 text-[13px] font-medium text-[#F4F6F9] truncate">
                    <BookOpen className="w-3.5 h-3.5 text-[#9097A6] shrink-0" />
                    <span className="truncate">{sk.title || sk.name}</span>
                  </span>
                  <span className="tabular-nums text-[11.5px] text-[#9097A6]">{sk.bytes} B</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}</SegmentPanel>

      {/* Sheets */}
      <Sheet open={addMemOpen} onClose={() => setAddMemOpen(false)} title="Save Memory">
        <div className="space-y-4">
          <input
            value={newTitle}
            onChange={e => setNewTitle(e.target.value)}
            placeholder="Short title"
            className="w-full px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.08] text-[13.5px] text-[#F4F6F9] outline-none"
          />
          <textarea
            value={newContent}
            onChange={e => setNewContent(e.target.value)}
            placeholder="Fact, preference, or hardware detail..."
            className="w-full h-32 px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.08] text-[13.5px] text-[#F4F6F9] outline-none"
          />
          <div className="grid grid-cols-2 gap-3">
            <select
              value={newCat}
              onChange={e => setNewCat(e.target.value)}
              className="px-3 py-2 rounded-xl bg-[#161921] border border-white/[0.08] text-[13px] text-[#F4F6F9] capitalize"
            >
              {CANONICAL_CATS.filter(c => c !== 'all').map(c => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <select
              value={newImp}
              onChange={e => setNewImp(Number(e.target.value))}
              className="px-3 py-2 rounded-xl bg-[#161921] border border-white/[0.08] text-[13px] text-[#F4F6F9]"
            >
              <option value={5}>5 · Critical</option>
              <option value={4}>4 · Important</option>
              <option value={3}>3 · Normal</option>
            </select>
          </div>
          <button
            type="button"
            onClick={() => void handleSaveMemory()}
            className="w-full py-2.5 rounded-xl bg-[#F4F6F9] text-[#090A0D] text-[13.5px] font-medium hover:bg-white cursor-pointer"
          >
            Save to Vault
          </button>
        </div>
      </Sheet>

      <Sheet open={addFactOpen} onClose={() => setAddFactOpen(false)} title="Add Knowledge Graph Fact">
        <div className="space-y-3">
          <input
            value={factSrc}
            onChange={e => setFactSrc(e.target.value)}
            placeholder="Subject (e.g. Owner)"
            className="w-full px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.08] text-[13.5px] text-[#F4F6F9] outline-none"
          />
          <input
            value={factRel}
            onChange={e => setFactRel(e.target.value)}
            placeholder="Relation (e.g. owns, uses, lives_in)"
            className="w-full px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.08] text-[13.5px] text-[#F4F6F9] outline-none"
          />
          <input
            value={factDst}
            onChange={e => setFactDst(e.target.value)}
            placeholder="Object (e.g. Smart Doorbell)"
            className="w-full px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.08] text-[13.5px] text-[#F4F6F9] outline-none"
          />
          <button
            type="button"
            onClick={() => void handleAddFact()}
            className="w-full py-2.5 rounded-xl bg-[#F4F6F9] text-[#090A0D] text-[13.5px] font-medium hover:bg-white cursor-pointer"
          >
            Assert Fact
          </button>
        </div>
      </Sheet>

      <Sheet open={importOpen} onClose={() => setImportOpen(false)} title="Import & Drop Zone">
        <div className="space-y-4">
          <textarea
            value={pasteText}
            onChange={e => setPasteText(e.target.value)}
            placeholder="Paste notes or markdown to distill into memories..."
            className="w-full h-28 px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.08] text-[13px] text-[#F4F6F9] outline-none"
          />
          <button
            type="button"
            onClick={async () => {
              if (!pasteText.trim()) return;
              const d = await apiJson<{ imported: number }>('/api/vault/import/text', 'POST', { text: pasteText });
              setPasteText('');
              showToast(`Imported ${d.imported} memories`, 'ok');
              setMemoryRevision(revision => revision + 1);
              await loadImports();
            }}
            className="w-full py-2 rounded-xl bg-[#1E222D] text-[#F4F6F9] text-[13px] font-medium hover:bg-white/[0.12] cursor-pointer"
          >
            Import Pasted Text
          </button>

          <label className="block p-5 rounded-xl border border-dashed border-white/[0.16] text-center text-[13px] text-[#9097A6] hover:border-white/[0.3] cursor-pointer">
            <input
              type="file"
              className="hidden"
              onChange={async e => {
                const file = e.target.files?.[0];
                if (!file) return;
                const fd = new FormData();
                fd.append('file', file);
                await apiFetch('/api/vault/import/file', { method: 'POST', body: fd });
                showToast(`Queued ${file.name}`, 'ok');
                await loadImports();
              }}
            />
            Upload Document or Archive (.zip, .json, .md, .txt)
          </label>

          <button
            type="button"
            onClick={async () => {
              await apiJson('/api/vault/import/scan-inbox', 'POST');
              showToast('Inbox scan queued', 'info');
              await loadImports();
            }}
            className="w-full py-2 rounded-xl bg-[#161921] border border-white/[0.08] text-[12.5px] text-[#9097A6] hover:text-[#F4F6F9] cursor-pointer"
          >
            Scan Server Inbox
          </button>

          {imports.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-white/[0.07]">
              {imports.slice(0, 5).map(r => (
                <div key={r.id} className="p-2.5 rounded-lg bg-[#161921] text-[12px] text-[#9097A6]">
                  <div className="font-medium text-[#F4F6F9]">
                    {r.filename || `Import #${r.id}`} · {r.status}
                  </div>
                  <div>{r.detail}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Sheet>

      <Sheet open={Boolean(openSkill)} onClose={() => setOpenSkill(null)} title={openSkill?.name || 'Skill'}>
        <pre className="whitespace-pre-wrap font-mono text-[12.5px] text-[#E6E9EF] leading-relaxed">
          {openSkill?.content}
        </pre>
      </Sheet>
    </div>
  );
};
