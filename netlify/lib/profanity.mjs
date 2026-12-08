// Same word lists the Laravel controllers used.
export const BAD_WORDS = [
  'fuck', 'shit', 'asshole', 'bitch', 'bastard', 'cunt', 'cock', 'whore', 'slut',
  'troll', 'fake', 'spam', 'test', 'dummy', 'asdf', 'qwerty',
  'putangina', 'putang ina', 'gago', 'tarantado', 'tanga', 'ulol', 'bobo', 'hayop', 'tae',
];

export const TROLL_DOMAINS = [
  'mailinator.com', 'yopmail.com', '10minutemail.com', 'tempmail.com',
  'trashmail.com', 'guerrillamail.com', 'sharklasers.com', 'getairmail.com',
  'dispostable.com', 'burnmailer.com',
];

export function hasBadWord(text) {
  const lower = String(text || '').toLowerCase();
  return lower !== '' && BAD_WORDS.some((w) => lower.includes(w));
}

export function isTrollEmail(email) {
  const lower = String(email || '').toLowerCase();
  return TROLL_DOMAINS.some((d) => lower.includes(`@${d}`));
}

// Checks a name/email pair; returns Laravel-style errors keyed by the given field names.
export function checkNameEmail(name, email, nameField, emailField) {
  const errors = {};
  if (hasBadWord(name)) errors[nameField] = ['Prohibited or invalid name detected. Please use a valid name.'];
  if (hasBadWord(email)) errors[emailField] = ['Prohibited or invalid email address detected.'];
  else if (isTrollEmail(email)) errors[emailField] = ['Prohibited or temporary email provider detected. Please use a valid email address.'];
  return errors;
}
