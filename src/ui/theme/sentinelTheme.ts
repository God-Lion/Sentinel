import { createTheme, type ThemeOptions } from '@mui/material/styles';
import { composeMuiThemeMemoized, DEFAULT_THEME_CONFIG } from '@serafort/ui-tokens';

const baseTheme = composeMuiThemeMemoized({
  currentMode: 'dark',
  direction: 'ltr',
  settings: {
    mode: 'dark',
    skin: 'default',
    layout: 'horizontal',
    effect: 'glass',
  } as any,
  tenantTheme: DEFAULT_THEME_CONFIG,
});

/**
 * Sentinel dark cockpit theme composed on top of `@serafort/ui-tokens`
 * (`composeMuiThemeMemoized`) with Sentinel-specific contrast and motion overrides.
 */
export const sentinelTheme = createTheme(baseTheme as unknown as ThemeOptions, {
  palette: {
    mode: 'dark',
    background: {
      default: '#030712',
      paper: 'rgba(17, 24, 39, 0.65)',
    },
    primary: {
      main: '#818cf8',
      light: '#a5b4fc',
      dark: '#4f46e5',
    },
    secondary: {
      main: '#f472b6',
      light: '#f9a8d4',
      dark: '#db2777',
    },
    success: {
      main: '#10b981',
      light: '#34d399',
      dark: '#059669',
    },
    warning: {
      main: '#f59e0b',
      light: '#fbbf24',
      dark: '#d97706',
    },
    error: {
      main: '#f43f5e',
      light: '#fb7185',
      dark: '#e11d48',
    },
    info: {
      main: '#0ea5e9',
      light: '#38bdf8',
      dark: '#0284c7',
    },
    divider: 'rgba(255, 255, 255, 0.12)',
    text: {
      primary: '#f8fafc',
      secondary: '#94a3b8',
      disabled: '#8b9ab0',
    },
  },
  typography: {
    fontFamily: ['"Outfit"', '"Inter"', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', 'sans-serif'].join(','),
    h4: { fontWeight: 800, letterSpacing: '-0.03em' },
    h6: { fontWeight: 700, letterSpacing: '-0.02em' },
    button: { textTransform: 'none', fontWeight: 600, letterSpacing: '0.01em' },
  },
  shape: { borderRadius: 16 },
  components: {
    MuiCssBaseline: {
      styleOverrides: {
        html: { scrollBehavior: 'smooth' },
        body: {
          overflowX: 'hidden',
          backgroundImage:
            'radial-gradient(900px 500px at 8% -10%, rgba(99,102,241,0.14), transparent 60%), radial-gradient(800px 500px at 100% 0%, rgba(168,85,247,0.10), transparent 60%)',
          backgroundRepeat: 'no-repeat',
          backgroundAttachment: 'fixed',
        },
        '*::-webkit-scrollbar': { width: 10, height: 10 },
        '*::-webkit-scrollbar-thumb': { background: 'rgba(148,163,184,0.25)', borderRadius: 8 },
        '*::-webkit-scrollbar-thumb:hover': { background: 'rgba(148,163,184,0.4)' },
        ':focus-visible': { outline: '2px solid #a5b4fc', outlineOffset: 2 },
        '@media (prefers-reduced-motion: reduce)': {
          '*': { animation: 'none !important', transition: 'none !important' },
        },
      },
    },
    MuiButton: {
      styleOverrides: {
        root: {
          borderRadius: 12,
          padding: '8px 24px',
          transition: 'all 0.2s ease-in-out',
          '&:hover': { transform: 'translateY(-2px)' },
        },
        containedPrimary: {
          background: 'linear-gradient(135deg, #6366F1 0%, #A855F7 100%)',
          boxShadow: '0 8px 20px -6px rgba(99, 102, 241, 0.6)',
          '&:hover': {
            background: 'linear-gradient(135deg, #4F46E5 0%, #9333EA 100%)',
            boxShadow: '0 12px 24px -6px rgba(99, 102, 241, 0.8)',
          },
        },
      },
    },
    MuiPaper: {
      styleOverrides: {
        root: {
          backgroundImage: 'none',
          backdropFilter: 'blur(12px)',
          border: '1px solid rgba(255, 255, 255, 0.10)',
          boxShadow: '0 16px 40px -12px rgba(0, 0, 0, 0.5)',
        },
      },
    },
    MuiChip: {
      styleOverrides: {
        root: {
          fontWeight: 600,
          borderRadius: 8,
          transition: 'all 0.2s',
          '&:hover': { transform: 'scale(1.02)' },
        },
      },
    },
    MuiTabs: {
      styleOverrides: {
        indicator: {
          height: 3,
          borderRadius: '3px 3px 0 0',
          background: 'linear-gradient(90deg, #6366F1 0%, #A855F7 100%)',
        },
      },
    },
    MuiTab: {
      styleOverrides: {
        root: {
          transition: 'color 0.2s ease-in-out',
          '&.Mui-selected': { color: '#F8FAFC' },
        },
      },
    },
  },
});

export default sentinelTheme;
