import React, { useState, useEffect } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Paper from '@mui/material/Paper';
import Chip from '@mui/material/Chip';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import InputAdornment from '@mui/material/InputAdornment';
import CircularProgress from '@mui/material/CircularProgress';
import Grid from '@mui/material/Grid';
import Tabs from '@mui/material/Tabs';
import Tab from '@mui/material/Tab';
import Alert from '@mui/material/Alert';
import Tooltip from '@mui/material/Tooltip';
import SchemaRoundedIcon from '@mui/icons-material/SchemaRounded';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';
import AccountTreeRoundedIcon from '@mui/icons-material/AccountTreeRounded';
import RouteRoundedIcon from '@mui/icons-material/RouteRounded';
import OpenInNewRoundedIcon from '@mui/icons-material/OpenInNewRounded';
import SpeedRoundedIcon from '@mui/icons-material/SpeedRounded';
import HubRoundedIcon from '@mui/icons-material/HubRounded';
import CodeRoundedIcon from '@mui/icons-material/CodeRounded';
import CallSplitRoundedIcon from '@mui/icons-material/CallSplitRounded';
import CallReceivedRoundedIcon from '@mui/icons-material/CallReceivedRounded';
import CallMadeRoundedIcon from '@mui/icons-material/CallMadeRounded';
import SyncRoundedIcon from '@mui/icons-material/SyncRounded';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import type { GraphNode, GraphDependencyResult, GraphPathResult } from '../../core/tools/graphify/types.js';

export const GraphifyExplorerCard: React.FC = () => {
  const graphStats = useAgentPipelineStore((state) => state.graphStats);
  const graphQueryResult = useAgentPipelineStore((state) => state.graphQueryResult);
  const isGraphQuerying = useAgentPipelineStore((state) => state.isGraphQuerying);
  const loadGraphStats = useAgentPipelineStore((state) => state.loadGraphStats);
  const queryGraphify = useAgentPipelineStore((state) => state.queryGraphify);
  const findGraphDependencies = useAgentPipelineStore((state) => state.findGraphDependencies);
  const findGraphPath = useAgentPipelineStore((state) => state.findGraphPath);

  const [searchQuery, setSearchQuery] = useState('');
  const [activeTab, setActiveTab] = useState<'search' | 'path'>('search');
  const [selectedNode, setSelectedNode] = useState<GraphNode | null>(null);
  const [depResult, setDepResult] = useState<GraphDependencyResult | null>(null);
  const [isLoadingDeps, setIsLoadingDeps] = useState(false);

  // Path finder state
  const [pathStart, setPathStart] = useState('loadAgent');
  const [pathEnd, setPathEnd] = useState('validateWidgetDsl');
  const [pathResult, setPathResult] = useState<GraphPathResult | null>(null);
  const [isFindingPath, setIsFindingPath] = useState(false);

  useEffect(() => {
    loadGraphStats();
    queryGraphify('agent');
  }, [loadGraphStats, queryGraphify]);

  const handleSearch = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!searchQuery.trim()) {
      queryGraphify('agent');
      return;
    }
    queryGraphify(searchQuery.trim());
    setSelectedNode(null);
    setDepResult(null);
  };

  const handleSelectNode = async (node: GraphNode) => {
    setSelectedNode(node);
    setIsLoadingDeps(true);
    try {
      const deps = await findGraphDependencies(node.label || node.id);
      setDepResult(deps);
    } finally {
      setIsLoadingDeps(false);
    }
  };

  const handleTracePath = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!pathStart.trim() || !pathEnd.trim()) return;
    setIsFindingPath(true);
    try {
      const res = await findGraphPath(pathStart.trim(), pathEnd.trim());
      setPathResult(res);
    } finally {
      setIsFindingPath(false);
    }
  };

  const handleOpenGraphHtml = () => {
    // Open static exported graph.html
    window.open('/graphify-out/graph.html', '_blank');
  };

  return (
    <Paper
      elevation={0}
      sx={{
        p: { xs: 2.5, md: 3.5 },
        borderRadius: '20px',
        border: '1px solid',
        borderColor: 'rgba(56, 189, 248, 0.3)',
        background: 'linear-gradient(135deg, rgba(15, 23, 42, 0.85) 0%, rgba(30, 41, 59, 0.75) 100%)',
        backdropFilter: 'blur(16px)',
        boxShadow: '0 8px 32px rgba(0, 0, 0, 0.4)',
      }}
    >
      {/* Top Banner */}
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2, mb: 3 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <Box
            sx={{
              width: 44,
              height: 44,
              borderRadius: '12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'linear-gradient(135deg, #0284c7 0%, #38bdf8 100%)',
              color: '#ffffff',
              boxShadow: '0 4px 14px rgba(56, 189, 248, 0.4)',
            }}
          >
            <SchemaRoundedIcon sx={{ fontSize: 28 }} />
          </Box>
          <Box>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
              <Typography variant='h6' sx={{ fontWeight: 800, letterSpacing: '-0.01em' }}>
                Graphify AST Knowledge Graph
              </Typography>
              <Chip
                label='Deterministic Code Graph'
                size='small'
                color='info'
                variant='outlined'
                sx={{ fontSize: '0.7rem', fontWeight: 700 }}
              />
            </Box>
            <Typography variant='caption' sx={{ color: 'text.secondary' }}>
              Subsystem topology, interface contract discovery, and zero-blind-traversal routing &bull; Tree-Sitter AST
            </Typography>
          </Box>
        </Box>

        {/* Stats & Actions */}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
          {graphStats && (
            <Chip
              icon={<HubRoundedIcon />}
              label={`${graphStats.totalNodes} Nodes &bull; ${graphStats.totalEdges} Edges &bull; ${graphStats.totalCommunities} Clusters`}
              size='small'
              color='info'
              variant='outlined'
              sx={{ fontWeight: 700, fontSize: '0.75rem' }}
            />
          )}
          <Chip
            icon={<SpeedRoundedIcon />}
            label={`${graphQueryResult?.latencyMs || graphStats?.latencyMs || 6}ms (SLA < 180ms)`}
            size='small'
            color='success'
            variant='outlined'
            sx={{ fontWeight: 600, fontSize: '0.75rem' }}
          />
          <Tooltip title='Open interactive D3/vis-network browser view (graph.html)'>
            <Button
              size='small'
              variant='outlined'
              color='info'
              startIcon={<OpenInNewRoundedIcon />}
              onClick={handleOpenGraphHtml}
              sx={{ textTransform: 'none', borderRadius: '10px', fontSize: '0.75rem', fontWeight: 600 }}
            >
              Interactive Graph (HTML)
            </Button>
          </Tooltip>
        </Box>
      </Box>

      {/* Mode Tabs */}
      <Tabs
        value={activeTab}
        onChange={(_, val) => setActiveTab(val)}
        textColor='inherit'
        indicatorColor='primary'
        sx={{
          mb: 2.5,
          borderBottom: '1px solid rgba(255,255,255,0.08)',
          '& .MuiTab-root': { textTransform: 'none', fontWeight: 700, fontSize: '0.85rem', gap: 1, minHeight: 44 },
        }}
      >
        <Tab icon={<SearchRoundedIcon sx={{ fontSize: 18 }} />} iconPosition='start' label='AST Symbol Search' value='search' />
        <Tab icon={<RouteRoundedIcon sx={{ fontSize: 18 }} />} iconPosition='start' label='Shortest Call Path Tracer' value='path' />
      </Tabs>

      {activeTab === 'search' ? (
        <>
          {/* Search bar */}
          <Box
            component='form'
            onSubmit={handleSearch}
            sx={{ display: 'flex', gap: 1.5, alignItems: 'center', mb: 3 }}
          >
            <TextField
              fullWidth
              size='small'
              placeholder='Search AST nodes, symbols, schemas, functions (e.g., "loadAgent", "WidgetDSL", "CampaignInput", "tools")...'
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              slotProps={{
                input: {
                  startAdornment: (
                    <InputAdornment position='start'>
                      <SearchRoundedIcon sx={{ color: 'text.secondary' }} />
                    </InputAdornment>
                  ),
                },
              }}
              sx={{
                '& .MuiOutlinedInput-root': {
                  borderRadius: '12px',
                  backgroundColor: 'rgba(15, 23, 42, 0.6)',
                },
              }}
            />
            <Button
              type='submit'
              variant='contained'
              color='primary'
              disabled={isGraphQuerying}
              startIcon={isGraphQuerying ? <CircularProgress size={16} color='inherit' /> : <SearchRoundedIcon />}
              sx={{ px: 3, py: 1, borderRadius: '12px', textTransform: 'none', fontWeight: 700, whiteSpace: 'nowrap' }}
            >
              {isGraphQuerying ? 'Querying...' : 'Query AST'}
            </Button>
            <Button
              variant='outlined'
              startIcon={<SyncRoundedIcon />}
              onClick={() => {
                setSearchQuery('');
                queryGraphify('agent');
                setSelectedNode(null);
                setDepResult(null);
              }}
              sx={{ borderRadius: '12px', textTransform: 'none', whiteSpace: 'nowrap' }}
            >
              Reset
            </Button>
          </Box>

          {/* Quick preset chips */}
          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mb: 2.5, alignItems: 'center' }}>
            <Typography variant='caption' sx={{ color: 'text.secondary', fontWeight: 600 }}>
              Quick AST Filters:
            </Typography>
            {['loadAgent', 'MnemoryClient', 'WidgetDSL', 'LeadArchitectureSpec', 'validateWidgetDsl', 'SanitizedLogViewer'].map((filter) => (
              <Chip
                key={filter}
                label={filter}
                size='small'
                clickable
                onClick={() => {
                  setSearchQuery(filter);
                  queryGraphify(filter);
                }}
                sx={{
                  fontSize: '0.75rem',
                  fontFamily: 'monospace',
                  backgroundColor: 'rgba(56, 189, 248, 0.1)',
                  border: '1px solid rgba(56, 189, 248, 0.25)',
                  '&:hover': { backgroundColor: 'rgba(56, 189, 248, 0.25)' },
                }}
              />
            ))}
          </Box>

          {/* Master-Detail Grid */}
          <Grid container spacing={2.5}>
            {/* Left Column: Matched Nodes */}
            <Grid size={{ xs: 12, md: selectedNode ? 6 : 12 }}>
              <Typography variant='subtitle2' sx={{ fontWeight: 700, mb: 1.5, display: 'flex', alignItems: 'center', gap: 1 }}>
                <AccountTreeRoundedIcon sx={{ fontSize: 18, color: 'info.main' }} />
                Matched Code Symbols ({graphQueryResult?.matchedNodes.length || 0})
              </Typography>

              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.2, maxHeight: 420, overflowY: 'auto', pr: 1 }}>
                {graphQueryResult?.matchedNodes.length === 0 ? (
                  <Typography variant='body2' sx={{ color: 'text.secondary', py: 2, textAlign: 'center' }}>
                    No symbols match query '{graphQueryResult.query}'.
                  </Typography>
                ) : (
                  graphQueryResult?.matchedNodes.map((node) => {
                    const isSelected = selectedNode?.id === node.id;
                    return (
                      <Paper
                        key={node.id}
                        elevation={0}
                        onClick={() => handleSelectNode(node)}
                        sx={{
                          p: 1.8,
                          borderRadius: '12px',
                          border: '1px solid',
                          borderColor: isSelected ? 'primary.main' : 'rgba(255, 255, 255, 0.08)',
                          backgroundColor: isSelected ? 'rgba(99, 102, 241, 0.15)' : 'rgba(15, 23, 42, 0.5)',
                          cursor: 'pointer',
                          transition: 'all 0.18s ease-in-out',
                          '&:hover': {
                            borderColor: 'info.main',
                            transform: 'translateX(3px)',
                          },
                        }}
                      >
                        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 0.5 }}>
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                            <CodeRoundedIcon sx={{ fontSize: 18, color: 'info.light' }} />
                            <Typography variant='body2' sx={{ fontWeight: 700, fontFamily: 'monospace' }}>
                              {node.label}
                            </Typography>
                          </Box>
                          <Chip
                            label={`Cluster ${node.community}`}
                            size='small'
                            sx={{ fontSize: '0.65rem', height: 20 }}
                          />
                        </Box>
                        <Typography variant='caption' sx={{ color: 'text.secondary', fontFamily: 'monospace', display: 'block' }}>
                          {node.source_file}:{node.source_location || 'L1'}
                        </Typography>
                      </Paper>
                    );
                  })
                )}
              </Box>
            </Grid>

            {/* Right Column: Node Inbound/Outbound Dependencies */}
            {selectedNode && (
              <Grid size={{ xs: 12, md: 6 }}>
                <Paper
                  elevation={0}
                  sx={{
                    p: 2.5,
                    borderRadius: '14px',
                    border: '1px solid rgba(56, 189, 248, 0.3)',
                    backgroundColor: 'rgba(15, 23, 42, 0.7)',
                    height: '100%',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                  }}
                >
                  <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Box>
                      <Typography variant='subtitle1' sx={{ fontWeight: 800, fontFamily: 'monospace' }}>
                        {selectedNode.label}
                      </Typography>
                      <Typography variant='caption' sx={{ color: 'text.secondary', fontFamily: 'monospace' }}>
                        {selectedNode.source_file}:{selectedNode.source_location || 'L1'}
                      </Typography>
                    </Box>
                    <Chip label={`Cluster ${selectedNode.community}`} color='primary' size='small' />
                  </Box>

                  {isLoadingDeps ? (
                    <Box sx={{ py: 4, display: 'flex', justifyContent: 'center' }}>
                      <CircularProgress size={24} />
                    </Box>
                  ) : depResult ? (
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, overflowY: 'auto', maxHeight: 340 }}>
                      {/* Inbound Callers */}
                      <Box>
                        <Typography variant='caption' sx={{ fontWeight: 700, color: 'success.light', display: 'flex', alignItems: 'center', gap: 0.8, mb: 1 }}>
                          <CallReceivedRoundedIcon sx={{ fontSize: 16 }} />
                          Inbound Callers / Consumers ({depResult.totalInbound})
                        </Typography>
                        {depResult.inboundDependencies.length === 0 ? (
                          <Typography variant='caption' sx={{ color: 'text.disabled', fontStyle: 'italic', pl: 1 }}>
                            No inbound callers detected (Root entrypoint or top-level orchestrator).
                          </Typography>
                        ) : (
                          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.8 }}>
                            {depResult.inboundDependencies.map((d, i) => (
                              <Paper key={i} sx={{ p: 1, borderRadius: '8px', backgroundColor: 'rgba(255,255,255,0.03)' }}>
                                <Typography variant='caption' sx={{ fontWeight: 700, fontFamily: 'monospace' }}>
                                  {d.source.label} <span style={{ color: '#94a3b8' }}>({d.relation})</span>
                                </Typography>
                                <Typography variant='caption' sx={{ display: 'block', color: 'text.disabled', fontFamily: 'monospace' }}>
                                  {d.source.source_file}
                                </Typography>
                              </Paper>
                            ))}
                          </Box>
                        )}
                      </Box>

                      {/* Outbound Calls */}
                      <Box>
                        <Typography variant='caption' sx={{ fontWeight: 700, color: 'info.light', display: 'flex', alignItems: 'center', gap: 0.8, mb: 1 }}>
                          <CallMadeRoundedIcon sx={{ fontSize: 16 }} />
                          Outbound Downstream Dependencies ({depResult.totalOutbound})
                        </Typography>
                        {depResult.outboundDependencies.length === 0 ? (
                          <Typography variant='caption' sx={{ color: 'text.disabled', fontStyle: 'italic', pl: 1 }}>
                            No downstream dependencies (Leaf node).
                          </Typography>
                        ) : (
                          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.8 }}>
                            {depResult.outboundDependencies.map((d, i) => (
                              <Paper key={i} sx={{ p: 1, borderRadius: '8px', backgroundColor: 'rgba(255,255,255,0.03)' }}>
                                <Typography variant='caption' sx={{ fontWeight: 700, fontFamily: 'monospace' }}>
                                  {d.target.label} <span style={{ color: '#94a3b8' }}>({d.relation})</span>
                                </Typography>
                                <Typography variant='caption' sx={{ display: 'block', color: 'text.disabled', fontFamily: 'monospace' }}>
                                  {d.target.source_file}
                                </Typography>
                              </Paper>
                            ))}
                          </Box>
                        )}
                      </Box>
                    </Box>
                  ) : null}
                </Paper>
              </Grid>
            )}
          </Grid>
        </>
      ) : (
        /* Path Tracer Tab */
        <Box component='form' onSubmit={handleTracePath} sx={{ display: 'flex', flexDirection: 'column', gap: 2.5 }}>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>
            Find the shortest dependency hop path between two components across the entire codebase AST.
          </Typography>

          <Grid container spacing={2}>
            <Grid size={{ xs: 12, sm: 5 }}>
              <TextField
                fullWidth
                size='small'
                label='Source Symbol'
                value={pathStart}
                onChange={(e) => setPathStart(e.target.value)}
                sx={{ borderRadius: '10px' }}
              />
            </Grid>
            <Grid size={{ xs: 12, sm: 5 }}>
              <TextField
                fullWidth
                size='small'
                label='Target Symbol'
                value={pathEnd}
                onChange={(e) => setPathEnd(e.target.value)}
                sx={{ borderRadius: '10px' }}
              />
            </Grid>
            <Grid size={{ xs: 12, sm: 2 }}>
              <Button
                type='submit'
                fullWidth
                variant='contained'
                color='primary'
                disabled={isFindingPath}
                startIcon={isFindingPath ? <CircularProgress size={16} /> : <RouteRoundedIcon />}
                sx={{ height: '40px', borderRadius: '10px', textTransform: 'none', fontWeight: 700 }}
              >
                {isFindingPath ? 'Tracing...' : 'Trace Path'}
              </Button>
            </Grid>
          </Grid>

          {pathResult && (
            <Box sx={{ mt: 2 }}>
              {pathResult.found ? (
                <Alert severity='success' sx={{ borderRadius: '12px' }}>
                  <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
                    Shortest Path Found: {pathResult.hops} Hop(s) in {pathResult.latencyMs}ms (Strict SLA &lt; 180ms)
                  </Typography>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mt: 1.5 }}>
                    {pathResult.path.map((node, i) => (
                      <React.Fragment key={node.id}>
                        <Chip
                          label={`${node.label} (${node.source_file.split('/').pop()})`}
                          size='small'
                          color={i === 0 ? 'primary' : i === pathResult.path.length - 1 ? 'success' : 'default'}
                          variant={i === 0 || i === pathResult.path.length - 1 ? 'filled' : 'outlined'}
                          sx={{ fontFamily: 'monospace', fontWeight: 600 }}
                        />
                        {i < pathResult.path.length - 1 && (
                          <Typography variant='caption' sx={{ color: 'text.secondary' }}>
                            &rarr;
                          </Typography>
                        )}
                      </React.Fragment>
                    ))}
                  </Box>
                </Alert>
              ) : (
                <Alert severity='warning' sx={{ borderRadius: '12px' }}>
                  No direct dependency path found between '{pathResult.startSymbol}' and '{pathResult.endSymbol}'. They may belong to decoupled modular subsystems.
                </Alert>
              )}
            </Box>
          )}
        </Box>
      )}
    </Paper>
  );
};

export default GraphifyExplorerCard;
