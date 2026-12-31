// The device consoles of this conversation, shared with the main process: every console
// the model opened or you opened, painted here by xterm.js from the raw device bytes. You
// take one to type on the device yourself — the model's actions wait while you hold it —
// and give it back. They are tabs of the terminal mode, beside your shells.
import {
  BANNER_PARTS,
  bannerActionClass,
  bannerClass,
} from 'circle-design/components/banner';
import { TERM_PARTS } from 'circle-design/components/terminal';
import { useCallback, useEffect, useRef } from 'react';
import { Hand, KeyRound } from 'lucide-react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { hexToRgb, palette, terminalAnsiHex } from '../../../../src/ink/theme';
import type {
  LocalTerminalRow,
  TerminalProfileRow,
  TerminalSessionRow,
  TerminalState,
  TerminalTargetRow,
} from '../../../desktop/src/contracts';
import { desktopHost } from '../host';
import { useTerminalState } from './useTerminalState';
import { Button } from '../components/ui';
import { t } from '../i18n';
import { claimTerminalKeyboard } from '../model/terminal-keyboard';
import { elapsedText } from '../model/elapsed';
import {
  applyCodeType,
  codeType,
  measureAgain,
  onCodeFontLoaded,
  TYPE_ATTRIBUTES,
} from '../code-font';
import { useTerminalScreenReader } from '../terminal-accessibility';

// The emulator's colours come from Circle's own palette, so the screen sits on the
// window: background, text and the sixteen ANSI slots alike, refreshed on a theme switch.
function xtermTheme(): Partial<ITheme> {
  const p = palette();
  const theme: Record<string, string> = {
    background: p.bg_hex,
    foreground: p.fg_hex,
    cursor: p.fg_hex,
    selectionBackground: `rgb(${hexToRgb(p.fg_hex).join(' ')} / 25%)`,
  };
  terminalAnsiHex().forEach((hex, slot) => (theme[`ansi${slot}`] = hex));
  return theme as Partial<ITheme>;
}

const bytes = (base64: string): Uint8Array =>
  Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

/** A console that is still there to use: connecting, ready, or held by someone. */
// A console is on the row while it is up. Holding one does not keep a closed
// one on screen: the tab has to go when its device connection has.
const isLive = (row: TerminalSessionRow) =>
  row.state === 'connecting' || row.state === 'ready';

export interface DeviceTerminals {
  /** The desktop application is here to hold device consoles. */
  available: boolean;
  rows: TerminalSessionRow[];
  profiles: TerminalProfileRow[];
  /** A device whose host key must be trusted before the login goes on. */
  asking: TerminalState['pendingKey'];
  /** A console Circle handed to the person. */
  handoff: TerminalState['handoff'];
  /** What Circle is doing in each of the person's own terminal tabs. */
  local: LocalTerminalRow[];
  /**
   * The order the person dragged the tab row into, as the main process keeps it for
   * every window: undefined where the application holds none.
   */
  order?: string[];
  /** Keep the row's new order in the main process; false where it cannot. */
  arrange: (order: string[]) => boolean;
  /** Reach a saved device; the id of the console that opened. */
  connectProfile: (name: string) => Promise<string>;
  /** Reach a device by its address, without saving it; the id of the console. */
  connectTarget: (target: TerminalTargetRow) => Promise<string>;
  /** Close a console: the promise settles when the main process has done it. */
  disconnect: (row: TerminalSessionRow) => Promise<void>;
  attach: (row: TerminalSessionRow) => void;
  detach: (row: TerminalSessionRow) => void;
  /** Take one of the person's terminal tabs from Circle, or give it back. */
  takeTab: (row: LocalTerminalRow) => void;
  /** Answer a device key: the console the answer opened, '' when it opened none. */
  answerHostKey: (decision: 'once' | 'always' | 'reject') => Promise<string>;
  giveBackTab: (row: LocalTerminalRow) => void;
  /** End what Circle is doing in a tab, without taking it. */
  stopTab: (row: LocalTerminalRow) => void;
}

export function useDeviceTerminals(sessionId: string): DeviceTerminals {
  const host = desktopHost();
  const state = useTerminalState(sessionId);
  const quiet = useCallback(() => {}, []);
  return {
    available: !!host,
    rows: (state?.sessions ?? []).filter(isLive),
    profiles: state?.profiles ?? [],
    asking: state?.pendingKey,
    handoff: state?.handoff,
    local: state?.local ?? [],
    order: state?.order,
    arrange: (order) => {
      if (!host?.terminalArrange) return false;
      void host.terminalArrange(sessionId, order).catch(quiet);
      return true;
    },
    // The console this connect opened, not whichever is newest: the model may have
    // opened one meanwhile.
    connectProfile: async (name) => {
      const next = await host!.terminalConnect(sessionId, name);
      // Only what this connect opened; a fallback would select some other console.
      return next.opened ?? '';
    },
    connectTarget: async (target) => {
      const next = await host!.terminalConnectTarget(sessionId, target);
      return next.opened ?? '';
    },
    // A close that did not work says so: the panel that asked reports it.
    disconnect: (row) =>
      host!.terminalDisconnect(sessionId, row.id).then(() => undefined),
    attach: (row) => void host?.terminalAttach(sessionId, row.id).catch(quiet),
    detach: (row) => void host?.terminalDetach(sessionId, row.id).catch(quiet),
    takeTab: (row) => void host?.terminalAttach(sessionId, row.id).catch(quiet),
    giveBackTab: (row) =>
      void host?.terminalDetach(sessionId, row.id).catch(quiet),
    stopTab: (row) =>
      void host?.terminalStop?.(sessionId, row.id)?.catch(quiet),
    // The answer's own state says which console it opened, so the panel can show
    // that one: a connect that stopped at a device key used to leave the person
    // looking at whatever tab was already in front.
    answerHostKey: async (decision) => {
      const next = await host!.terminalHostKey(sessionId, decision);
      return next.opened ?? '';
    },
  };
}

/** What a console says about itself, for its tab's tooltip. */
export function deviceStateWord(row: TerminalSessionRow): string {
  if (row.held === 'handoff') return t('Circle handed it to you');
  if (row.held === 'attach') return t('you have the terminal');
  if (row.state === 'connecting') return t('connecting');
  if (row.state === 'ready')
    return row.quiet < 1500
      ? t('the device is answering')
      : t('quiet {time}', {
          time: elapsedText(`${Math.round(row.quiet / 1000)}s`),
        });
  return row.state === 'error' ? row.detail || t('failed') : t('closed');
}

/**
 * The screen of the selected console. One emulator serves every console: choosing
 * another repaints it from the recent raw stream, so it never waits for the device to
 * speak again to show where it stands. Typing is live only while you hold the console.
 */
export function DeviceSurface({
  sessionId,
  row,
  visible,
  refresh,
}: {
  sessionId: string;
  row: TerminalSessionRow | undefined;
  visible: boolean;
  /** Bumped to repaint the screen from the device's recent stream. */
  refresh?: number;
}) {
  const host = desktopHost();
  const activeId = row?.id ?? '';
  const screenReaderMode = useTerminalScreenReader();
  const screenRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | undefined>(undefined);
  const fitRef = useRef<FitAddon | undefined>(undefined);
  const holder = useRef({ activeId: '', held: '', sessionId });
  holder.current = { activeId, held: row?.held ?? '', sessionId };

  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.screenReaderMode = screenReaderMode;
  }, [screenReaderMode]);

  useEffect(() => {
    const el = screenRef.current;
    if (!el || termRef.current) return;
    const term = new Terminal({
      ...codeType(),
      screenReaderMode,
      scrollback: 2000,
      disableStdin: true,
      theme: xtermTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    termRef.current = term;
    fitRef.current = fit;
    // What you type goes to the device you hold; nobody else's keystrokes move.
    term.onData((data) => {
      const now = holder.current;
      if (now.held && now.activeId)
        void desktopHost()?.terminalInput(now.sessionId, now.activeId, data);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sizeSoon = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        // A hidden surface has no size to fit to.
        if (!el.clientWidth) return;
        fit.fit();
        const now = holder.current;
        if (!now.activeId) return;
        // The manager ignores a size it already has, so this may fire freely.
        void desktopHost()?.terminalResize(
          now.sessionId,
          now.activeId,
          term.cols,
          term.rows,
        );
      }, 120);
    };
    const observer = new ResizeObserver(sizeSoon);
    observer.observe(el);
    let gone = false;
    const fontLoaded = () => {
      if (gone) return;
      measureAgain(term);
      sizeSoon();
    };
    onCodeFontLoaded(fontLoaded);
    const themeWatch = new MutationObserver(() => {
      term.options.theme = xtermTheme();
      applyCodeType(term, sizeSoon);
      onCodeFontLoaded(fontLoaded);
    });
    themeWatch.observe(document.documentElement, {
      attributes: true,
      attributeFilter: TYPE_ATTRIBUTES,
    });
    return () => {
      gone = true;
      clearTimeout(timer);
      observer.disconnect();
      themeWatch.disconnect();
      term.dispose();
      termRef.current = undefined;
      fitRef.current = undefined;
    };
  }, []);

  // Raw device bytes, in the main process's coalesced batches, straight to the emulator.
  useEffect(() => {
    if (!host) return;
    return host.onTerminalEvent((event) => {
      if (
        event.kind === 'data' &&
        event.conversation === sessionId &&
        event.session === holder.current.activeId
      )
        termRef.current?.write(bytes(event.bytes));
    });
  }, [host, sessionId]);

  useEffect(() => {
    const term = termRef.current;
    if (!term || !host || !activeId) return;
    let gone = false;
    term.reset();
    void host
      .terminalSnapshot(sessionId, activeId)
      .then((raw) => {
        if (!gone && raw) term.write(bytes(raw));
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [host, sessionId, activeId, refresh]);

  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.disableStdin = !(row?.held ?? '');
  }, [row?.held]);

  // Showing the surface again fits it to the room it has now.
  useEffect(() => {
    if (!visible) return;
    const timer = setTimeout(() => {
      if (screenRef.current?.clientWidth) fitRef.current?.fit();
    }, 0);
    return () => clearTimeout(timer);
  }, [visible]);

  return (
    <div
      className={TERM_PARTS.screen}
      data-testid="device-screen"
      id={activeId ? `device-${activeId}` : undefined}
      hidden={!visible}
      ref={screenRef}
      onPointerDown={() => {
        const term = termRef.current;
        if (!term) return;
        claimTerminalKeyboard(
          () => {
            if (termRef.current === term) term.focus();
          },
          (text) => {
            if (termRef.current === term) term.input(text, true);
          },
        );
      }}
    />
  );
}

/**
 * What a device asks of you outside its screen: to trust a host key before the login goes
 * on, and the console Circle handed to you. A tab of yours that Circle handed over says why.
 */
export function DeviceNotices({
  devices,
  row,
  tab,
  tabName,
  onOpened,
  onProblem,
}: {
  devices: DeviceTerminals;
  row: TerminalSessionRow | undefined;
  /** What Circle is doing in the tab in front, when that is a terminal tab of yours. */
  tab?: LocalTerminalRow;
  tabName?: string;
  /** The console an answer opened: the panel shows that one. */
  onOpened?: (session: string) => void;
  /** Why an answer did not do its work, in the runtime's own words. */
  onProblem?: (message: string) => void;
}) {
  const { asking, handoff } = devices;
  // A button here either opens the console or says why it did not: a click
  // that changes nothing is the one fault a person cannot see for themselves.
  const answer = (decision: 'once' | 'always' | 'reject') =>
    void devices
      .answerHostKey(decision)
      .then((opened) => opened && onOpened?.(opened))
      .catch((error) =>
        onProblem?.(error instanceof Error ? error.message : String(error)),
      );
  return (
    <>
      {tab?.held === 'handoff' && (
        <div
          className={`${bannerClass({ page: true })} terminal-handoff`}
          role="status"
        >
          <div className={BANNER_PARTS.in}>
            <Hand className={BANNER_PARTS.icon} size={16} aria-hidden />
            <p className={BANNER_PARTS.body}>
              <span className={BANNER_PARTS.text}>
                {t('Circle hands you {name}', { name: tabName ?? '' })}
                {tab.reason ? `: ${tab.reason}` : ''}
              </span>
            </p>
          </div>
        </div>
      )}
      {asking && (
        <div
          className={`${bannerClass({ tone: 'warn', page: true })} terminal-ask`}
          role="alert"
        >
          <div className={BANNER_PARTS.in}>
            <KeyRound className={BANNER_PARTS.icon} size={16} aria-hidden />
            <p className={BANNER_PARTS.body}>
              <span className={BANNER_PARTS.text}>
                {t('trust this device key?')} <strong>{asking.profile}</strong>{' '}
                · {asking.host} · {asking.keyType}
                <br />
                <code>{asking.fingerprint}</code>
              </span>
            </p>
            <div className={BANNER_PARTS.actions}>
              <Button
                className={bannerActionClass()}
                onClick={() => answer('once')}
              >
                {t('connect once')}
              </Button>
              {asking.privateHost && (
                <Button
                  className={bannerActionClass()}
                  onClick={() => answer('always')}
                >
                  {t('trust for good')}
                </Button>
              )}
              <Button
                className={bannerActionClass()}
                onClick={() => answer('reject')}
              >
                {t('reject')}
              </Button>
            </div>
          </div>
        </div>
      )}
      {handoff && row && (
        <div className={`${bannerClass({ page: true })} terminal-handoff`}>
          <div className={BANNER_PARTS.in}>
            <Hand className={BANNER_PARTS.icon} size={16} aria-hidden />
            <p className={BANNER_PARTS.body}>
              <span className={BANNER_PARTS.text}>
                {t('Circle hands you {name}', { name: handoff.session })}
                {handoff.reason ? `: ${handoff.reason}` : ''}
              </span>
            </p>
            <div className={BANNER_PARTS.actions}>
              <Button
                className={bannerActionClass()}
                onClick={() => devices.detach(row)}
              >
                {t('give back')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
