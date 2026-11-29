/**
 * Consent text for the AI Garden Designer - OWNER: AI.
 *
 * The app shows exactly this text (GET /api/v1/ai/config → service.consent) and sends `consent: true` when
 * creating a session; the server stores `consentAt` and `consentVersion`. Change the version whenever the
 * text changes. Facts follow docs/integrations/openai.md §7 item 7 and §10 (data retention).
 */
export const AI_CONSENT_VERSION = '2026-11-21';

export const AI_CONSENT_TEXT = [
  'Your photo and the garden details you enter are sent to OpenAI (a US company) to create your design.',
  'OpenAI may keep them for up to 30 days for abuse monitoring and does not use them to train its models.',
  'Please use a photo of your outdoor space without people, and do not include car number plates or house numbers.',
  'Your photos and designs stay private to your account until you add them to a project request. You can delete a design session at any time.',
].join(' ');
