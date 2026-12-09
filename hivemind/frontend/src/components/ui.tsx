import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { ToastItem } from '../lib/types';

type SegmentProps<T extends string> = {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (val: T) => void;
  size?: 'xs' | 'sm';
};

const segmentGroupClass = 'inline-flex items-center rounded-lg bg-[#090A0D] p-1 border border-white/[0.07]';

function segmentClass(active: boolean, size: 'xs' | 'sm') {
  return [
    size === 'xs' ? 'px-2.5 py-1 text-xs' : 'px-3 py-1.5 text-[13px]',
    'font-medium rounded-md transition-all duration-150 ease-apple cursor-pointer',
    active ? 'bg-[#1E222D] text-[#F4F6F9] shadow-sm' : 'text-[#9097A6] hover:text-[#F4F6F9]',
  ].join(' ');
}

export function SegmentedRadioGroup<T extends string>({
  label,
  options,
  value,
  onChange,
  size = 'sm',
}: SegmentProps<T> & { label: string }) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className={segmentGroupClass}>
      {options.map(opt => {
        const active = opt.value === value;
        return (
          <label key={opt.value} className="relative flex">
            <input
              type="radio"
              name={name}
              value={opt.value}
              checked={active}
              onChange={() => onChange(opt.value)}
              onClick={() => { if (active) onChange(opt.value); }}
              className="peer sr-only"
            />
            <span className={segmentClass(active, size) + ' peer-focus-visible:outline-2 peer-focus-visible:outline-[#38BDF8]'}>
              {opt.label}
            </span>
          </label>
        );
      })}
    </div>
  );
}

export function SegmentedTabs<T extends string>({
  id,
  label,
  options,
  value,
  onChange,
  size = 'sm',
}: SegmentProps<T> & { id: string; label: string }) {
  const [focusedValue, setFocusedValue] = useState<T | null>(null);
  return (
    <div
      className={segmentGroupClass}
      role="tablist"
      aria-label={label}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedValue(null);
      }}
    >
      {options.map((opt, index) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            id={id + '-tab-' + opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={id + '-panel-' + opt.value}
            tabIndex={(focusedValue ?? value) === opt.value ? 0 : -1}
            onFocus={() => setFocusedValue(opt.value)}
            onClick={() => onChange(opt.value)}
            onKeyDown={event => {
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              const count = options.length;
              let next: number;
              switch (event.key) {
                case 'ArrowLeft': next = (index + count - 1) % count; break;
                case 'ArrowRight': next = (index + 1) % count; break;
                case 'Home': next = 0; break;
                case 'End': next = count - 1; break;
                default: return;
              }
              event.preventDefault();
              event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
            }}
            className={segmentClass(active, size) + ' focus-visible:outline-2 focus-visible:outline-[#38BDF8]'}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function SegmentPanel({ group, name, active, children }: {
  group: string;
  name: string;
  active: boolean;
  children: () => React.ReactNode;
}) {
  return (
    <div
      role="tabpanel"
      id={group + '-panel-' + name}
      aria-labelledby={group + '-tab-' + name}
      hidden={!active}
      tabIndex={active ? 0 : undefined}
      className="focus-visible:outline-2 focus-visible:outline-[#38BDF8]"
    >
      {active ? children() : null}
    </div>
  );
}

export function useModalFocus(
  open: boolean,
  preferredFocus: React.RefObject<HTMLElement | null>,
  fallbackFocus?: () => HTMLElement | undefined,
) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    const opener = document.activeElement;
    if (!dialog.open) dialog.showModal();
    preferredFocus.current?.focus({ preventScroll: true });
    return () => {
      if (dialog.open) dialog.close();
      // React can remove the dialog subtree before the browser restores focus.
      queueMicrotask(() => {
        const current = document.activeElement;
        if (!current || current === document.body || (dialog.contains(current) && !dialog.open)) {
          const target = (opener instanceof HTMLElement || opener instanceof SVGElement) &&
            opener !== document.body && opener.isConnected && opener.getClientRects().length ? opener : fallbackFocus?.();
          target?.focus({ preventScroll: true });
        }
      });
    };
  }, [open, preferredFocus, fallbackFocus]);

  return dialogRef;
}

export const Sheet: React.FC<{
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  fallbackFocus?: () => HTMLElement | undefined;
  children: React.ReactNode;
}> = ({ open, onClose, title, subtitle, fallbackFocus, children }) => {
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const dialogRef = useModalFocus(open, closeRef, fallbackFocus);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={e => {
        e.preventDefault();
        onClose();
      }}
      className="fixed inset-0 m-0 h-dvh w-screen max-h-none max-w-none overflow-hidden bg-transparent p-0 text-inherit backdrop:bg-black/65 backdrop:backdrop-blur-[2px]"
    >
      <div
        className="flex h-full items-end md:items-stretch md:justify-end"
        onClick={e => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <section
          className="relative w-full md:w-[440px] max-h-[88dvh] md:max-h-dvh overflow-y-auto bg-[#101217] border-t md:border-t-0 md:border-l border-white/[0.09] rounded-t-2xl md:rounded-none flex flex-col shadow-2xl"
          style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
        >
          <div className="md:hidden w-10 h-1 rounded-full bg-white/20 mx-auto mt-3 mb-1 shrink-0" />
          <div className="flex items-start justify-between gap-4 px-5 py-4 border-b border-white/[0.07] sticky top-0 bg-[#101217]/95 backdrop-blur-sm z-10">
            <div className="min-w-0">
              <h2 id={titleId} className="text-[16px] font-semibold tracking-tight text-[#F4F6F9] truncate">{title}</h2>
              {subtitle && <p className="text-[12px] text-[#9097A6] mt-0.5 truncate">{subtitle}</p>}
            </div>
            <button
              type="button"
              ref={closeRef}
              onClick={onClose}
              aria-label="Close"
              className="w-11 h-11 rounded-lg flex items-center justify-center text-[#9097A6] hover:text-[#F4F6F9] hover:bg-white/[0.06] focus-visible:outline-2 focus-visible:outline-[#38BDF8] transition-colors shrink-0 cursor-pointer"
            >
              <X className="w-4 h-4" strokeWidth={1.75} />
            </button>
          </div>
          <div className="p-5 flex-1">{children}</div>
        </section>
      </div>
    </dialog>
  );
};

export const ToastStack: React.FC<{ toasts: ToastItem[] }> = ({ toasts }) => {
  if (!toasts.length) return null;
  const dotColor: Record<ToastItem['tone'], string> = {
    ok: 'bg-[#30D158]',
    warn: 'bg-[#FF9F0A]',
    bad: 'bg-[#FF453A]',
    info: 'bg-[#38BDF8]',
  };
  return (
    <div
      className="fixed bottom-20 md:bottom-6 right-4 md:right-6 z-50 flex flex-col gap-2 pointer-events-none max-w-[340px]"
      aria-live="polite"
    >
      {toasts.map(t => (
        <div
          key={t.id}
          className="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.11] text-[13px] text-[#F4F6F9] shadow-xl pointer-events-auto"
        >
          <span className={`w-2 h-2 rounded-full shrink-0 ${dotColor[t.tone]}`} />
          <span className="leading-snug">{t.message}</span>
        </div>
      ))}
    </div>
  );
};

export const StatusDot: React.FC<{ ok: boolean; label?: string }> = ({ ok, label }) => (
  <span className="inline-flex items-center gap-1.5 text-[12px] text-[#9097A6]">
    <span className={`w-1.5 h-1.5 rounded-full ${ok ? 'bg-[#30D158]' : 'bg-[#FF453A]'}`} />
    {label}
  </span>
);
