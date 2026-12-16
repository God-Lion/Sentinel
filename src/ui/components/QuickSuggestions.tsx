import React, { useCallback, useEffect, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import AutoAwesomeRoundedIcon from '@mui/icons-material/AutoAwesomeRounded';
import ReplayRoundedIcon from '@mui/icons-material/ReplayRounded';
import RateReviewRoundedIcon from '@mui/icons-material/RateReviewRounded';
import DescriptionRoundedIcon from '@mui/icons-material/DescriptionRounded';
import SchoolRoundedIcon from '@mui/icons-material/SchoolRounded';
import PsychologyRoundedIcon from '@mui/icons-material/PsychologyRounded';
import ScienceRoundedIcon from '@mui/icons-material/ScienceRounded';
import ShieldRoundedIcon from '@mui/icons-material/ShieldRounded';
import RocketLaunchRoundedIcon from '@mui/icons-material/RocketLaunchRounded';
import MenuBookRoundedIcon from '@mui/icons-material/MenuBookRounded';
import PaletteRoundedIcon from '@mui/icons-material/PaletteRounded';
import ApiRoundedIcon from '@mui/icons-material/ApiRounded';
import RuleRoundedIcon from '@mui/icons-material/RuleRounded';
import ConstructionRoundedIcon from '@mui/icons-material/ConstructionRounded';
import BoltRoundedIcon from '@mui/icons-material/BoltRounded';
import WavingHandRoundedIcon from '@mui/icons-material/WavingHandRounded';
import VolunteerActivismRoundedIcon from '@mui/icons-material/VolunteerActivismRounded';
import LocalFireDepartmentRoundedIcon from '@mui/icons-material/LocalFireDepartmentRounded';
import HistoryRoundedIcon from '@mui/icons-material/HistoryRounded';
import type { Mood, Suggestion, SuggestionKind, SuggestionSet } from '../../core/workspace/types.js';
import { WorkspaceApi } from '../services/workspaceApi.js';
import { useWorkspace } from '../hooks/useWorkspaceStore.js';
import { useTaskBoardStore } from '../hooks/useTaskBoardStore.js';

const CATEGORY_ICONS: Record<string, React.ReactElement> = {
  retry: <ReplayRoundedIcon />,
  followup: <RateReviewRoundedIcon />,
  artifact: <DescriptionRoundedIcon />,
  lesson: <SchoolRoundedIcon />,
  memory: <PsychologyRoundedIcon />,
  tests: <ScienceRoundedIcon />,
  security: <ShieldRoundedIcon />,
  ci: <RocketLaunchRoundedIcon />,
  docker: <RocketLaunchRoundedIcon />,
  docs: <MenuBookRoundedIcon />,
  ui: <PaletteRoundedIcon />,
  api: <ApiRoundedIcon />,
  quality: <RuleRoundedIcon />,
  scaffold: <ConstructionRoundedIcon />,
  preset: <BoltRoundedIcon />,
};

const MOOD_ICONS: Record<Mood, typeof AutoAwesomeRoundedIcon> = {
  new: WavingHandRoundedIcon,
  returning: HistoryRoundedIcon,
  struggling: VolunteerActivismRoundedIcon,
  momentum: LocalFireDepartmentRoundedIcon,
  steady: AutoAwesomeRoundedIcon,
};

/** Where a suggestion comes from, in words, for the tooltip. */
const SOURCE_LABELS: Record<Suggestion['source'], string> = {
  workspace: 'From what this folder looks like',
  history: 'From what happened here',
  lesson: 'From a lesson an earlier run learned',
  artifact: 'From a saved deliverable',
  memory: 'From a decision recorded earlier',
  preset: 'A ready-made task of this profile',
};

interface Props {
  kind: SuggestionKind;
  /** The label before the chips. */
  label: string;
  /** Called with the suggestion the person picked: put it in the form. */
  onPick: (suggestion: Suggestion) => void;
  /**
   * What to show while the server cannot make suggestions (it keeps no workspaces, or is not reachable). Never shown for a
   * workspace the server did answer for, even when that answer is empty: nothing to suggest is an answer.
   */
  fallback?: Array<Pick<Suggestion, 'title' | 'description' | 'targetDirectory' | 'isHighImpact'> & Partial<Suggestion>>;
  max?: number;
}

/**
 * Quick Prompts and Quick Missions: chips made for the workspace in use (what its folder lacks, what its runs left undone, what its
 * people pick) with a line from the companion about how things have been going. Picking a chip fills the form and is remembered;
 * the cross dismisses it. The same component serves both screens; `kind` says which kind of ask.
 */
export const QuickSuggestions: React.FC<Props> = ({ kind, label, onPick, fallback = [], max = 5 }) => {
  const workspace = useWorkspace();
  const [set, setSet] = useState<SuggestionSet | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  // What the board has finished changes what is worth suggesting: reload when a run ends (and not on every poll)
  const finished = useTaskBoardStore((s) => s.tasks.filter((t) => t.status === 'done' || t.status === 'failed').length);

  const load = useCallback(async () => {
    if (!workspace) return;
    const mine = ++request.current;
    setLoading(true);
    try {
      const next = await WorkspaceApi.suggestions(workspace.id, kind);
      if (mine !== request.current) return;
      setSet(next);
      setFailed(false);
    } catch {
      if (mine === request.current) setFailed(true);
    } finally {
      if (mine === request.current) setLoading(false);
    }
  }, [workspace?.id, kind]);

  useEffect(() => {
    setSet((current) => (current && current.workspace.id === workspace?.id ? current : null));
    void load();
  }, [load, finished]);

  const remember = (suggestion: Suggestion, action: 'used' | 'dismissed') => {
    if (!workspace) return;
    // Fire and forget: choosing a chip never waits for the server's bookkeeping
    void WorkspaceApi.feedback(workspace.id, { kind, key: suggestion.key, action, category: suggestion.category, title: suggestion.title }).catch(() => undefined);
  };

  const dismiss = (suggestion: Suggestion) => {
    remember(suggestion, 'dismissed');
    setSet((current) => (current ? { ...current, suggestions: current.suggestions.filter((s) => s.key !== suggestion.key) } : current));
    // The slot it leaves is filled with the next best thing
    window.setTimeout(() => void load(), 400);
  };

  const live = set && workspace && set.workspace.id === workspace.id ? set : null;
  const offline = !live && (failed || !workspace);
  const items = (live?.suggestions ?? []).slice(0, max);
  const note = live?.companion;
  const MoodIcon = MOOD_ICONS[note?.mood ?? 'steady'];

  const chipSx = {
    fontSize: '0.74rem',
    fontWeight: 600,
    cursor: 'pointer',
    maxWidth: { xs: '100%', sm: 360 },
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    border: '1px solid rgba(255, 255, 255, 0.08)',
    '&:hover': { backgroundColor: 'rgba(129, 140, 248, 0.16)', borderColor: 'primary.light' },
  } as const;

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }} role='group' aria-label={label.replace(/:$/, '')}>
        <Typography variant='caption' sx={{ color: 'text.secondary', fontWeight: 700, mr: 0.5, letterSpacing: '0.02em' }}>
          {label}
        </Typography>

        {items.map((s) => (
          <Tooltip
            key={s.key}
            arrow
            title={
              <Box sx={{ maxWidth: 320 }}>
                <Typography variant='caption' sx={{ display: 'block', fontWeight: 700 }}>
                  {SOURCE_LABELS[s.source]}
                </Typography>
                <Typography variant='caption' sx={{ display: 'block' }}>
                  {s.reason}
                </Typography>
                <Typography variant='caption' sx={{ display: 'block', opacity: 0.8, mt: 0.5 }}>
                  Works in {s.targetDirectory === '.' ? 'the whole folder' : s.targetDirectory}
                  {s.isHighImpact ? ' · asks for your approval' : ''}
                </Typography>
              </Box>
            }
          >
            <Chip
              label={s.title}
              size='small'
              icon={CATEGORY_ICONS[s.category] ?? <AutoAwesomeRoundedIcon />}
              onClick={() => {
                remember(s, 'used');
                onPick(s);
              }}
              onDelete={() => dismiss(s)}
              deleteIcon={<CloseRoundedIcon aria-label={`Not now: ${s.title}`} />}
              sx={{ ...chipSx, '& .MuiChip-icon': { fontSize: 15 } }}
            />
          </Tooltip>
        ))}

        {offline &&
          fallback.slice(0, max).map((s) => (
            <Chip key={s.title} label={s.title} size='small' onClick={() => onPick({ key: `fallback:${s.title}`, category: 'preset', reason: '', source: 'preset', score: 0, ...s } as Suggestion)} sx={chipSx} />
          ))}

        {offline && fallback.length === 0 && (
          <Typography variant='caption' color='text.disabled'>
            suggestions are not available right now
          </Typography>
        )}
        {live && items.length === 0 && (
          <Typography variant='caption' color='text.disabled'>
            nothing to suggest right now
          </Typography>
        )}
        {loading && !live && !offline && (
          <Typography variant='caption' color='text.disabled'>
            looking around…
          </Typography>
        )}

        {workspace && (
          <Tooltip title='Look again'>
            <span>
              <IconButton size='small' aria-label={`Refresh ${label.replace(/:$/, '').toLowerCase()}`} onClick={() => void load()} disabled={loading} sx={{ p: 0.25 }}>
                <RefreshRoundedIcon sx={{ fontSize: 16 }} />
              </IconButton>
            </span>
          </Tooltip>
        )}
      </Box>

      {note && (
        <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.75, color: 'text.secondary' }} role='status' aria-live='polite'>
          <MoodIcon sx={{ fontSize: 15, mt: '2px', color: note.mood === 'struggling' ? 'warning.light' : 'primary.light' }} />
          <Typography variant='caption' sx={{ lineHeight: 1.45 }}>
            <b>{note.headline}.</b> {note.message}
            {note.facts.length > 0 && <span style={{ opacity: 0.7 }}> ({note.facts.join(' · ')})</span>}
          </Typography>
        </Box>
      )}
    </Box>
  );
};
