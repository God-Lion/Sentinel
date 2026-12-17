/**
 * Early process bootstrap: configures `UV_THREADPOOL_SIZE`, child `NODE_OPTIONS` heap flags,
 * OpenMP/BLAS thread budgets, and non-CUDA defaults before any libuv threadpool task executes.
 */
import './load_env.js';
import { applyProcessHardwareDefaults } from './hardware.js';

applyProcessHardwareDefaults();

