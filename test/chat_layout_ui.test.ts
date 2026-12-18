import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOP_HEADER_HEIGHT } from '../src/ui/components/ChatTopHeader.js';
import { PROGRESS_STRIP_HEIGHT } from '../src/ui/components/ChatProgressStrip.js';
import { DOCK_BASE_HEIGHT } from '../src/ui/components/ChatInputDock.js';

const readUi = (rel: string) => readFileSync(join(process.cwd(), 'src', 'ui', rel), 'utf8');

describe('Chat UI decluttered layout, progress strip & morphing dock contracts', () => {
  it('1. keeps the top header within 48dp-56dp with consolidated overflow menu', () => {
    expect(TOP_HEADER_HEIGHT).toBeGreaterThanOrEqual(48);
    expect(TOP_HEADER_HEIGHT).toBeLessThanOrEqual(56);

    const header = readUi('components/ChatTopHeader.tsx');
    expect(header).toContain("aria-label='Session menu and settings'");
    expect(header).toContain("position: 'sticky'");
    expect(header).not.toContain('<Avatar');
  });

  it('2. places a 32dp-36dp sticky breadcrumb & live state progress strip beneath the top bar', () => {
    expect(PROGRESS_STRIP_HEIGHT).toBeGreaterThanOrEqual(32);
    expect(PROGRESS_STRIP_HEIGHT).toBeLessThanOrEqual(36);

    const strip = readUi('components/ChatProgressStrip.tsx');
    expect(strip).toContain('top: TOP_HEADER_HEIGHT');
    expect(strip).toContain("type LiveSessionState = 'Idle' | 'Listening' | 'Thinking' | 'Acting'");
    expect(strip).toContain('LinearProgress');
    expect(strip).toContain("variant={hasDeterminate ? 'determinate' : 'indeterminate'}");
  });

  it('3. uses a single-column scrollable canvas with 16dp horizontal margins and dockHeight + 16dp bottom padding', () => {
    const screen = readUi('screens/ChatScreen.tsx');
    expect(screen).toContain("data-testid='chat-main-canvas'");
    expect(screen).toContain('px: 2');
    expect(screen).toContain('pb: `${dockHeight + 16}px`');
  });

  it('4. anchors a 56dp-64dp sticky bottom dock with >= 48x48dp tap targets and safe-area padding', () => {
    expect(DOCK_BASE_HEIGHT).toBeGreaterThanOrEqual(56);
    expect(DOCK_BASE_HEIGHT).toBeLessThanOrEqual(64);

    const dock = readUi('components/ChatInputDock.tsx');
    expect(dock).toContain("pb: 'max(12px, env(safe-area-inset-bottom))'");
    expect(dock).toContain('width: 48,\n                    height: 48');
    expect(dock).toContain('ResizeObserver');
  });

  it('5. morphs the dock into waveform + live transcript in voice mode and blurs input on text submit', () => {
    const dock = readUi('components/ChatInputDock.tsx');
    expect(dock).toContain("data-testid='voice-dock-bar'");
    expect(dock).toContain('<VoiceWave');
    expect(dock).toContain('inputRef.current?.blur()');

    const screen = readUi('screens/ChatScreen.tsx');
    expect(screen).toContain("data-testid='live-status-card'");
    expect(screen).toContain('useVoiceSession');
  });
});
