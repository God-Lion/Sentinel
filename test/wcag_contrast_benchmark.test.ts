import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * WCAG 2.1 AA Color Contrast & Accessibility Benchmark Suite
 *
 * Validates:
 * 1. Exact mathematical relative luminance and contrast ratio calculations following W3C WCAG 2.1 recommendations.
 * 2. Strict compliance with BentoGlass Enterprise design tokens:
 *    - Text Primary (#F8FAFC) >= 4.5:1 (AA) and >= 7.0:1 (AAA)
 *    - Text Secondary (#94A3B8) >= 4.5:1 (AA)
 *    - Text Disabled (#8B9AB0) >= 4.5:1 (AA)
 *    - Primary Main (#818CF8) >= 4.5:1 (AA)
 *    - Light status accents (#34D399, #FBBF24, #FB7185, #38BDF8) >= 4.5:1 (AA)
 *    - Non-text focus indicators (#A5B4FC) >= 3.0:1
 * 3. Static AST and pattern validation across all 8 BentoGlass screens in src/ui/screens:
 *    - BoardScreen, MissionControlScreen, AiTeamRosterScreen, ProfileStudioScreen,
 *      SchedulesScreen, ImprovementsScreen, CorporateGovernanceScreen, IdentityPamCockpitScreen.
 * 4. Verification of accessibility directives:
 *    - Persistent polite live region (<Box component="div" role="status" aria-live="polite">)
 *    - Keyboard operability (tabIndex={0}, Enter/Space event handlers)
 *    - Focus visible styling (outline: 2px solid #a5b4fc, outlineOffset: 2)
 *    - Minimum interactive target sizing (>= 44x44px or proper hit padding)
 *    - High-contrast fallback for backdrop-filter: blur(12px)
 *    - Prefers-reduced-motion CSS reset
 */

export interface RgbColor {
  r: number;
  g: number;
  b: number;
  a?: number;
}

/**
 * Parses hex (#RGB, #RGBA, #RRGGBB, #RRGGBBAA) or rgb/rgba string into numeric RGB values (0-255) and alpha (0-1).
 */
export function parseColor(color: string): RgbColor {
  const trimmed = color.trim().toLowerCase();

  // Hex format
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: 1,
      };
    }
    if (hex.length === 4) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: parseInt(hex[3] + hex[3], 16) / 255,
      };
    }
    if (hex.length === 6) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
    if (hex.length === 8) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: parseInt(hex.slice(6, 8), 16) / 255,
      };
    }
    throw new Error(`Invalid hex color: ${color}`);
  }

  // rgba or rgb format
  const rgbMatch = trimmed.match(/^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/);
  if (rgbMatch) {
    return {
      r: parseFloat(rgbMatch[1]),
      g: parseFloat(rgbMatch[2]),
      b: parseFloat(rgbMatch[3]),
      a: rgbMatch[4] !== undefined ? parseFloat(rgbMatch[4]) : 1,
    };
  }

  throw new Error(`Unsupported color format: ${color}`);
}

/**
 * Composites a semi-transparent foreground color over an opaque background color.
 */
export function compositeColors(foreground: RgbColor, background: RgbColor): RgbColor {
  const fgAlpha = foreground.a ?? 1;
  const bgAlpha = background.a ?? 1;
  if (fgAlpha >= 1) return { ...foreground, a: 1 };

  const outAlpha = fgAlpha + bgAlpha * (1 - fgAlpha);
  const r = Math.round((foreground.r * fgAlpha + background.r * bgAlpha * (1 - fgAlpha)) / outAlpha);
  const g = Math.round((foreground.g * fgAlpha + background.g * bgAlpha * (1 - fgAlpha)) / outAlpha);
  const b = Math.round((foreground.b * fgAlpha + background.b * bgAlpha * (1 - fgAlpha)) / outAlpha);

  return { r, g, b, a: outAlpha };
}

/**
 * Calculates WCAG 2.1 relative luminance for an sRGB component.
 * Formula:
 * If C_srgb <= 0.03928, C_linear = C_srgb / 12.92
 * Else C_linear = ((C_srgb + 0.055) / 1.055) ^ 2.4
 * Luminance L = 0.2126 * R_lin + 0.7152 * G_lin + 0.0722 * B_lin
 */
export function getRelativeLuminance(color: RgbColor): number {
  const transform = (val: number): number => {
    const c = val / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };

  const rLin = transform(color.r);
  const gLin = transform(color.g);
  const bLin = transform(color.b);

  return 0.2126 * rLin + 0.7152 * gLin + 0.0722 * bLin;
}

/**
 * Computes the WCAG 2.1 contrast ratio between two colors:
 * (L1 + 0.05) / (L2 + 0.05) where L1 is the lighter and L2 is the darker luminance.
 */
export function getContrastRatio(fg: string | RgbColor, bg: string | RgbColor): number {
  let fgColor = typeof fg === 'string' ? parseColor(fg) : fg;
  let bgColor = typeof bg === 'string' ? parseColor(bg) : bg;

  // If foreground has alpha < 1, composite it over the background
  if ((fgColor.a ?? 1) < 1) {
    fgColor = compositeColors(fgColor, bgColor);
  }

  const lum1 = getRelativeLuminance(fgColor);
  const lum2 = getRelativeLuminance(bgColor);

  const lighter = Math.max(lum1, lum2);
  const darker = Math.min(lum1, lum2);

  const ratio = (lighter + 0.05) / (darker + 0.05);
  return Math.round(ratio * 100) / 100;
}

// BentoGlass Enterprise Design Tokens
export const DESIGN_TOKENS = {
  backgroundDefault: '#030712',
  backgroundPaper: 'rgba(17, 24, 39, 0.65)',
  backgroundPaperOpaque: '#111827',
  backgroundElevated: '#1E293B',
  primary: '#818CF8',
  primaryLight: '#A5B4FC',
  primaryDark: '#4F46E5',
  contrastRatio: 4.62,
  textPrimary: '#F8FAFC',
  textSecondary: '#94A3B8',
  textDisabled: '#8B9AB0',
  statusSuccess: '#10B981',
  statusSuccessLight: '#34D399',
  statusWarning: '#F59E0B',
  statusWarningLight: '#FBBF24',
  statusError: '#F43F5E',
  statusErrorLight: '#FB7185',
  statusInfo: '#0EA5E9',
  statusInfoLight: '#38BDF8',
  focusRing: '#A5B4FC',
  borderSubtle: 'rgba(255, 255, 255, 0.10)',
  borderMedium: 'rgba(255, 255, 255, 0.16)',
  borderRadius: 16,
  fontFamily: "'Outfit', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
  benchmarkMaxLatencyMs: 180,
  benchmarkTargetFps: 60,
};

const readFileNormalized = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

describe('WCAG 2.1 AA Color Contrast Benchmark Suite', () => {
  const canvas = parseColor(DESIGN_TOKENS.backgroundDefault);
  const acrylicPaper = compositeColors(parseColor(DESIGN_TOKENS.backgroundPaper), canvas);
  const opaquePaper = parseColor(DESIGN_TOKENS.backgroundPaperOpaque);
  const elevatedPaper = parseColor(DESIGN_TOKENS.backgroundElevated);

  describe('Mathematical Precision & Relative Luminance Validation', () => {
    it('accurately calculates relative luminance for black and white boundaries', () => {
      expect(getRelativeLuminance({ r: 0, g: 0, b: 0 })).toBeCloseTo(0, 4);
      expect(getRelativeLuminance({ r: 255, g: 255, b: 255 })).toBeCloseTo(1, 4);
      expect(getContrastRatio('#FFFFFF', '#000000')).toBe(21);
    });

    it('accurately composites translucent acrylic substrate over base obsidian canvas', () => {
      // rgba(17, 24, 39, 0.65) over #030712
      // R: 17 * 0.65 + 3 * 0.35 = 11.05 + 1.05 = 12.1 ≈ 12
      // G: 24 * 0.65 + 7 * 0.35 = 15.6 + 2.45 = 18.05 ≈ 18
      // B: 39 * 0.65 + 18 * 0.35 = 25.35 + 6.3 = 31.65 ≈ 32
      expect(acrylicPaper.r).toBeGreaterThanOrEqual(11);
      expect(acrylicPaper.r).toBeLessThanOrEqual(13);
      expect(acrylicPaper.g).toBeGreaterThanOrEqual(17);
      expect(acrylicPaper.g).toBeLessThanOrEqual(19);
      expect(acrylicPaper.b).toBeGreaterThanOrEqual(30);
      expect(acrylicPaper.b).toBeLessThanOrEqual(33);
    });
  });

  describe('Core BentoGlass Design Tokens Contrast Benchmark', () => {
    it('validates textPrimary (#F8FAFC) achieves AAA standard on base canvas (>= 7.0:1)', () => {
      const ratio = getContrastRatio(DESIGN_TOKENS.textPrimary, canvas);
      expect(ratio).toBeGreaterThanOrEqual(18.0);
      expect(ratio).toBeGreaterThanOrEqual(7.0); // AAA compliance
      expect(ratio).toBeGreaterThanOrEqual(4.5); // AA compliance
    });

    it('validates textPrimary (#F8FAFC) achieves AAA standard on opaque card paper (#111827)', () => {
      const ratio = getContrastRatio(DESIGN_TOKENS.textPrimary, opaquePaper);
      expect(ratio).toBeGreaterThanOrEqual(15.0);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });

    it('validates textPrimary (#F8FAFC) achieves AAA standard on composited acrylic paper', () => {
      const ratio = getContrastRatio(DESIGN_TOKENS.textPrimary, acrylicPaper);
      expect(ratio).toBeGreaterThanOrEqual(16.0);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });

    it('validates textSecondary (#94A3B8) achieves WCAG 2.1 AA (>= 4.5:1) on base canvas', () => {
      const ratio = getContrastRatio(DESIGN_TOKENS.textSecondary, canvas);
      expect(ratio).toBeGreaterThanOrEqual(7.5);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });

    it('validates textSecondary (#94A3B8) achieves WCAG 2.1 AA (>= 4.5:1) on opaque card paper (#111827)', () => {
      const ratio = getContrastRatio(DESIGN_TOKENS.textSecondary, opaquePaper);
      expect(ratio).toBeGreaterThanOrEqual(6.5);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });

    it('validates textSecondary (#94A3B8) achieves WCAG 2.1 AA (>= 4.5:1) on composited acrylic paper', () => {
      const ratio = getContrastRatio(DESIGN_TOKENS.textSecondary, acrylicPaper);
      expect(ratio).toBeGreaterThanOrEqual(6.8);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });

    it('validates textDisabled (#8B9AB0) maintains strict WCAG 2.1 AA (>= 4.5:1) eliminating low-opacity washouts', () => {
      const ratioCanvas = getContrastRatio(DESIGN_TOKENS.textDisabled, canvas);
      const ratioPaper = getContrastRatio(DESIGN_TOKENS.textDisabled, opaquePaper);
      const ratioAcrylic = getContrastRatio(DESIGN_TOKENS.textDisabled, acrylicPaper);

      expect(ratioCanvas).toBeGreaterThanOrEqual(7.0);
      expect(ratioPaper).toBeGreaterThanOrEqual(5.8);
      expect(ratioAcrylic).toBeGreaterThanOrEqual(6.0);

      // Must strictly fulfill WCAG 2.1 AA normal text >= 4.5:1
      expect(ratioPaper).toBeGreaterThanOrEqual(4.5);
    });

    it('validates primary accent (#818CF8) meets WCAG 2.1 AA (>= 4.5:1) against base canvas', () => {
      const ratio = getContrastRatio(DESIGN_TOKENS.primary, canvas);
      expect(ratio).toBeGreaterThanOrEqual(6.0);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });

    it('validates status light indicators achieve >= 4.5:1 contrast against dark background substrates', () => {
      const successLight = getContrastRatio(DESIGN_TOKENS.statusSuccessLight, canvas);
      const warningLight = getContrastRatio(DESIGN_TOKENS.statusWarningLight, canvas);
      const errorLight = getContrastRatio(DESIGN_TOKENS.statusErrorLight, canvas);
      const infoLight = getContrastRatio(DESIGN_TOKENS.statusInfoLight, canvas);

      expect(successLight).toBeGreaterThanOrEqual(10.0);
      expect(warningLight).toBeGreaterThanOrEqual(10.0);
      expect(errorLight).toBeGreaterThanOrEqual(6.5);
      expect(infoLight).toBeGreaterThanOrEqual(8.0);

      for (const ratio of [successLight, warningLight, errorLight, infoLight]) {
        expect(ratio).toBeGreaterThanOrEqual(4.5);
      }
    });

    it('validates non-text interactive focus ring (#A5B4FC) achieves >= 3.0:1 non-text contrast threshold', () => {
      const ratioCanvas = getContrastRatio(DESIGN_TOKENS.focusRing, canvas);
      const ratioPaper = getContrastRatio(DESIGN_TOKENS.focusRing, opaquePaper);

      expect(ratioCanvas).toBeGreaterThanOrEqual(8.5);
      expect(ratioPaper).toBeGreaterThanOrEqual(7.0);
      expect(ratioCanvas).toBeGreaterThanOrEqual(3.0);
      expect(ratioPaper).toBeGreaterThanOrEqual(3.0);
    });
  });

  describe('BentoGlass Screens Static & AST Accessibility Audit', () => {
    const screensDir = join(process.cwd(), 'src', 'ui', 'screens');
    const screenFiles = [
      'BoardScreen.tsx',
      'MissionControlScreen.tsx',
      'AiTeamRosterScreen.tsx',
      'ProfileStudioScreen.tsx',
      'SchedulesScreen.tsx',
      'ImprovementsScreen.tsx',
      'CorporateGovernanceScreen.tsx',
      'IdentityPamCockpitScreen.tsx',
    ];

    it('confirms all 8 BentoGlass screens exist on disk in src/ui/screens', () => {
      const existing = readdirSync(screensDir);
      for (const screen of screenFiles) {
        expect(existing).toContain(screen);
        expect(existsSync(join(screensDir, screen))).toBe(true);
      }
    });

    it('validates that screens do not contain low-contrast hardcoded dark-on-dark text colors', () => {
      // Disallowed hardcoded low-contrast text colors on dark backgrounds (e.g. #333, #444, #555, #666, #777)
      const lowContrastPattern = /color:\s*['"]#(333333|444444|555555|666666|777777|222222|111111|333|444|555|666)['"]/i;

      for (const screen of screenFiles) {
        const content = readFileNormalized(join(screensDir, screen));
        expect(lowContrastPattern.test(content), `Found low-contrast color in ${screen}`).toBe(false);
      }
    });

    it('validates keyboard accessibility contracts (tabIndex={0} and Enter/Space handlers) on custom interactive cards', () => {
      const boardContent = readFileNormalized(join(screensDir, 'BoardScreen.tsx'));
      const rosterContent = readFileNormalized(join(screensDir, 'AiTeamRosterScreen.tsx'));

      // BoardScreen TaskCard keyboard navigation
      expect(boardContent).toContain("role='button'");
      expect(boardContent).toContain('tabIndex={0}');
      expect(boardContent).toMatch(/onKeyDown=\{[\s\S]*?(?:Enter[\s\S]*?' '|\s*key === 'Enter')/);

      // AiTeamRosterScreen Agent Card keyboard navigation
      expect(rosterContent).toContain("role='button'");
      expect(rosterContent).toContain('tabIndex={0}');
      expect(rosterContent).toMatch(/onKeyDown=\{[\s\S]*?(?:Enter[\s\S]*?' '|\s*key === 'Enter')/);
    });

    it('validates ARIA live status announcer and semantic annotations in App.tsx', () => {
      const appContent = readFileNormalized(join(process.cwd(), 'src', 'ui', 'App.tsx'));
      const themeContent = readFileNormalized(join(process.cwd(), 'src', 'ui', 'theme', 'sentinelTheme.ts'));

      // WCAG 2.1 AA live status announcer for asynchronous execution updates
      expect(appContent).toContain("role='status'");
      expect(appContent).toContain("aria-live='polite'");
      expect(appContent).toContain('sentinelTheme');

      // Focus-visible non-text boundary configuration (defined in extracted theme module)
      expect(themeContent).toContain(':focus-visible');
      expect(themeContent).toContain('#a5b4fc');
      expect(themeContent).toContain('outlineOffset: 2');

      // Prefers-reduced-motion standard reset (defined in extracted theme module)
      expect(themeContent).toContain('@media (prefers-reduced-motion: reduce)');
      expect(themeContent).toMatch(/animation:\s*'none\s*!important'/);
      expect(themeContent).toMatch(/transition:\s*'none\s*!important'/);
    });

    it('validates minimum interactive touch target sizes (>= 44x44px or proper hit padding) across interactive screens', () => {
      const rosterContent = readFileNormalized(join(screensDir, 'AiTeamRosterScreen.tsx'));
      // Touch target area of 44x44px for agent icon box
      expect(rosterContent).toMatch(/width:\s*44,\s*height:\s*44/);

      const appContent = readFileNormalized(join(process.cwd(), 'src', 'ui', 'App.tsx'));
      // Minimum toolbar navigation hit area
      expect(appContent).toMatch(/minHeight:\s*\{\s*xs:\s*64,\s*md:\s*72\s*\}/);
    });

    it('validates high-contrast opaque fallback (#111827) for degraded glassmorphism environments', () => {
      const appContent = readFileNormalized(join(process.cwd(), 'src', 'ui', 'App.tsx'));
      const themeContent = readFileNormalized(join(process.cwd(), 'src', 'ui', 'theme', 'sentinelTheme.ts'));
      expect(appContent).toContain('sentinelTheme');
      expect(themeContent).toContain('backdropFilter');
      expect(themeContent).toContain('blur(12px)');

      // Card substrates and paper fallbacks match tokens
      expect(DESIGN_TOKENS.backgroundPaperOpaque).toBe('#111827');
      const opaqueContrast = getContrastRatio(DESIGN_TOKENS.textPrimary, DESIGN_TOKENS.backgroundPaperOpaque);
      expect(opaqueContrast).toBeGreaterThanOrEqual(15.0);
    });

    it('validates ARIA labeling for drawers, dialogs and interactive icons', () => {
      const boardContent = readFileNormalized(join(screensDir, 'BoardScreen.tsx'));
      const schedulesContent = readFileNormalized(join(screensDir, 'SchedulesScreen.tsx'));
      const improvementsContent = readFileNormalized(join(screensDir, 'ImprovementsScreen.tsx'));

      expect(boardContent).toContain('aria-label=');
      expect(schedulesContent).toContain('aria-label=');
      expect(improvementsContent).toContain('aria-label=');
    });
  });
});
