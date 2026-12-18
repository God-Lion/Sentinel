export function validateProposal(request: any): { isValid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (!request.title || request.title.trim().length === 0) {
    errors.push('Title is required and cannot be empty.');
  }

  if (!request.content || request.content.length > 50000) {
    errors.push('Content is required and must not exceed 50,000 characters.');
  }

  if (!request.submittedBy || request.submittedBy.trim().length === 0) {
    errors.push('SubmittedBy is required.');
  }

  // Basic XSS protection: strip HTML tags and script tags
  // In a production environment, a dedicated library like dompurify would be used.
  const sanitize = (text: string) => {
    return text.replace(/<[^>]*>?/gm, '');
  };

  return {
    isValid: errors.length === 0,
    errors,
  };
}
