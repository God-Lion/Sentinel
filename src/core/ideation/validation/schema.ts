export function sanitizeProposalText(text: string): string {
  return String(text ?? '').replace(/<[^>]*>?/gm, '');
}

export function validateProposal(request: any): {
  isValid: boolean;
  errors: string[];
  sanitized: { title: string; content: string; submittedBy: string };
} {
  const errors: string[] = [];

  const sanitizedTitle = typeof request?.title === 'string' ? sanitizeProposalText(request.title).trim() : '';
  const sanitizedContent = typeof request?.content === 'string' ? sanitizeProposalText(request.content) : '';
  const submittedBy = typeof request?.submittedBy === 'string' ? request.submittedBy.trim() : '';

  if (!sanitizedTitle) {
    errors.push('Title is required and cannot be empty.');
  }

  if (!sanitizedContent || sanitizedContent.length > 50000) {
    errors.push('Content is required and must not exceed 50,000 characters.');
  }

  if (!submittedBy) {
    errors.push('SubmittedBy is required.');
  }

  return {
    isValid: errors.length === 0,
    errors,
    sanitized: {
      title: sanitizedTitle,
      content: sanitizedContent,
      submittedBy,
    },
  };
}
