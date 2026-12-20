// An option that grants more than this one answer: it changes how every later prompt is asked ("don't ask again",
// "always", "this session", a mode that answers prompts itself). Only the owner grants that (core/delegate-items.js
// answer rules), and an answer typed into a dialog for a request never picks one (core/requests.js keysFor).
export const LOOSENS = /don'?t ask again|\balways\b|allow all|\b(this|the|whole|entire) session\b|bypass|auto-?accept|accept all|auto[- ]?mode|skip (all )?permissions|yolo|dangerously/i;
