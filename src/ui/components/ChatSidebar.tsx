import React, { useMemo, useState } from 'react';
import {
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  FormControlLabel,
  IconButton,
  InputAdornment,
  List,
  ListItemButton,
  ListItemText,
  ListSubheader,
  Menu,
  MenuItem,
  Switch,
  TextField,
  Typography,
} from '@mui/material';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';
import MoreVertRoundedIcon from '@mui/icons-material/MoreVertRounded';
import PushPinRoundedIcon from '@mui/icons-material/PushPinRounded';
import type { Conversation } from '../services/chatApi.js';
import { groupConversations } from '../utils/chatGroups.js';

interface Props {
  conversations: Conversation[];
  activeId: string | null;
  loading: boolean;
  search: string;
  onSearch: (q: string) => void;
  showArchived: boolean;
  onShowArchived: (on: boolean) => void;
  onSelect: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, title: string) => void;
  onPin: (c: Conversation) => void;
  onArchive: (c: Conversation) => void;
  onDelete: (id: string) => void;
  onExport: (c: Conversation, format: 'markdown' | 'json') => void;
}

/** The saved conversations: search, a "New chat" button, and each chat's rename / pin / archive / delete menu. */
export const ChatSidebar: React.FC<Props> = ({ conversations, activeId, loading, search, onSearch, showArchived, onShowArchived, onSelect, onNew, onRename, onPin, onArchive, onDelete, onExport }) => {
  const [menu, setMenu] = useState<{ anchor: HTMLElement; conversation: Conversation } | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [deleting, setDeleting] = useState<Conversation | null>(null);

  // While searching the matches are one flat list, best (newest) first, as a search result is
  const groups = useMemo(() => (search.trim() ? [{ label: 'Results', conversations }] : groupConversations(conversations)), [conversations, search]);
  const closeMenu = () => setMenu(null);

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <Box sx={{ p: 1.5, display: 'flex', flexDirection: 'column', gap: 1 }}>
        <Button variant='contained' startIcon={<AddRoundedIcon />} onClick={onNew} sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 600 }}>
          New chat
        </Button>
        <TextField
          size='small'
          placeholder='Search chats'
          value={search}
          onChange={(e) => onSearch(e.target.value)}
          slotProps={{
            input: {
              startAdornment: (
                <InputAdornment position='start'>
                  <SearchRoundedIcon fontSize='small' />
                </InputAdornment>
              ),
            },
          }}
        />
      </Box>

      <Box sx={{ flexGrow: 1, overflowY: 'auto', minHeight: 0 }}>
        {groups.length === 0 && (
          <Typography variant='body2' color='text.secondary' sx={{ px: 2, py: 3, textAlign: 'center' }}>
            {loading ? 'Loading…' : search.trim() ? 'No chats match.' : showArchived ? 'No archived chats.' : 'No saved chats yet. Send a message to start one.'}
          </Typography>
        )}
        {groups.map((group) => (
          <List key={group.label} dense disablePadding subheader={<ListSubheader sx={{ bgcolor: 'transparent', lineHeight: '28px', fontSize: 12 }}>{group.label}</ListSubheader>}>
            {group.conversations.map((c) => (
              <ListItemButton
                key={c.id}
                selected={c.id === activeId}
                onClick={() => onSelect(c.id)}
                sx={{ borderRadius: 2, mx: 1, pr: 0.5, '& .chat-more': { opacity: 0 }, '&:hover .chat-more, &.Mui-selected .chat-more': { opacity: 1 } }}
              >
                {c.pinned && !search.trim() && <PushPinRoundedIcon sx={{ fontSize: 14, mr: 0.75, color: 'text.secondary' }} />}
                <ListItemText primary={c.title} slotProps={{ primary: { noWrap: true, fontSize: 14 } }} />
                {c.channel !== 'web' && <Chip label={c.channel} size='small' variant='outlined' sx={{ height: 18, fontSize: 10, mr: 0.5, textTransform: 'capitalize' }} />}
                <IconButton
                  className='chat-more'
                  size='small'
                  aria-label={`Options for ${c.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setMenu({ anchor: e.currentTarget, conversation: c });
                  }}
                >
                  <MoreVertRoundedIcon fontSize='small' />
                </IconButton>
              </ListItemButton>
            ))}
          </List>
        ))}
      </Box>

      <Box sx={{ px: 2, py: 1, borderTop: '1px solid', borderColor: 'divider' }}>
        <FormControlLabel control={<Switch size='small' checked={showArchived} onChange={(e) => onShowArchived(e.target.checked)} />} label={<Typography variant='caption'>Archived chats</Typography>} />
      </Box>

      <Menu anchorEl={menu?.anchor} open={Boolean(menu)} onClose={closeMenu}>
        <MenuItem
          onClick={() => {
            if (menu) setRenaming({ id: menu.conversation.id, title: menu.conversation.title });
            closeMenu();
          }}
        >
          Rename
        </MenuItem>
        {!menu?.conversation.archived && (
          <MenuItem
            onClick={() => {
              if (menu) onPin(menu.conversation);
              closeMenu();
            }}
          >
            {menu?.conversation.pinned ? 'Unpin' : 'Pin'}
          </MenuItem>
        )}
        <MenuItem
          onClick={() => {
            if (menu) onArchive(menu.conversation);
            closeMenu();
          }}
        >
          {menu?.conversation.archived ? 'Unarchive' : 'Archive'}
        </MenuItem>
        <MenuItem
          onClick={() => {
            if (menu) onExport(menu.conversation, 'markdown');
            closeMenu();
          }}
        >
          Export as Markdown
        </MenuItem>
        <MenuItem
          onClick={() => {
            if (menu) onExport(menu.conversation, 'json');
            closeMenu();
          }}
        >
          Export as JSON
        </MenuItem>
        <MenuItem
          sx={{ color: 'error.main' }}
          onClick={() => {
            if (menu) setDeleting(menu.conversation);
            closeMenu();
          }}
        >
          Delete
        </MenuItem>
      </Menu>

      <Dialog open={Boolean(renaming)} onClose={() => setRenaming(null)} fullWidth maxWidth='xs'>
        <DialogTitle>Rename chat</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            fullWidth
            margin='dense'
            value={renaming?.title ?? ''}
            onChange={(e) => setRenaming((r) => (r ? { ...r, title: e.target.value } : r))}
            slotProps={{ htmlInput: { maxLength: 120 } }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && renaming?.title.trim()) {
                onRename(renaming.id, renaming.title);
                setRenaming(null);
              }
            }}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRenaming(null)}>Cancel</Button>
          <Button
            variant='contained'
            disabled={!renaming?.title.trim()}
            onClick={() => {
              if (renaming) onRename(renaming.id, renaming.title);
              setRenaming(null);
            }}
          >
            Save
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={Boolean(deleting)} onClose={() => setDeleting(null)}>
        <DialogTitle>Delete this chat?</DialogTitle>
        <DialogContent>
          <DialogContentText>“{deleting?.title}” and all of its messages will be removed for good.</DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeleting(null)}>Cancel</Button>
          <Button
            color='error'
            variant='contained'
            onClick={() => {
              if (deleting) onDelete(deleting.id);
              setDeleting(null);
            }}
          >
            Delete
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
};
