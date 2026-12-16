import { clsx, type ClassValue } from 'clsx';

/** Joins conditional class names. This project has no Tailwind, so there is no conflict-merging step to run after clsx. */
export const cn = (...inputs: ClassValue[]): string => clsx(inputs);
