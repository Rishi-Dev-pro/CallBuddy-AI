const {
  normalizeSpeakerName,
  redactSecrets,
  stripBoundaryTags,
  stripControlChars,
  truncateUtf16Safe,
} = require("./intelligence/safetyGuard");

const DEFAULT_VOICE_ROOM_MEMORY_CHARS = 4000;

function isSameLine(candidate, currentLine) {
  if (!candidate || !currentLine) return false;
  if (candidate === currentLine) return true;
  if (
    candidate.createdAt &&
    currentLine.createdAt &&
    new Date(candidate.createdAt).getTime() !== new Date(currentLine.createdAt).getTime()
  ) {
    return false;
  }
  if (
    candidate.participantId &&
    currentLine.participantId &&
    candidate.participantId === currentLine.participantId &&
    String(candidate.content || "").trim() === String(currentLine.content || "").trim()
  ) {
    return true;
  }
  return (
    candidate.speakerType === currentLine.speakerType &&
    String(candidate.speakerName || "") === String(currentLine.speakerName || "") &&
    String(candidate.content || "").trim() === String(currentLine.content || "").trim()
  );
}

function buildVoiceRoomMemory(
  transcript = [],
  limit = 28,
  { currentLine = null, maxChars = DEFAULT_VOICE_ROOM_MEMORY_CHARS } = {}
) {
  if (!Array.isArray(transcript) || transcript.length === 0) {
    return "";
  }

  const filtered = transcript.filter(
    (line) => line?.content && !line.isPrivate && line.speakerType !== "system"
  );
  if (filtered.length > 0 && currentLine) {
    const scanStart = Math.max(0, filtered.length - 6);
    for (let i = filtered.length - 1; i >= scanStart; i -= 1) {
      if (isSameLine(filtered[i], currentLine)) {
        filtered.splice(i, 1);
        break;
      }
    }
  }

  const bounded = filtered.slice(-Math.max(1, Number(limit) || 28));
  const formattedReversed = [];
  let usedChars = 0;

  for (let i = bounded.length - 1; i >= 0; i -= 1) {
    const line = bounded[i];
    const isAssistant = line.speakerType === "assistant";
    const speaker = isAssistant
      ? "CALLBUDDY AI"
      : normalizeSpeakerName(line.speakerName, {
          fallback: "Participant",
          blockImpersonation: true,
          maxChars: 48,
        });
    const redactedContent = redactSecrets(
      stripControlChars(String(line.content || ""), { preserveNewlines: false })
    );
    const stripped = stripBoundaryTags(truncateUtf16Safe(redactedContent, 1200))
      .replace(/\s+/g, " ")
      .trim();
    const cleanContent = truncateUtf16Safe(stripped, 600);

    if (!cleanContent) continue;

    const entry = `${speaker}: ${cleanContent}`;
    if (formattedReversed.length > 0 && usedChars + entry.length + 1 > maxChars) {
      break;
    }
    formattedReversed.push(entry);
    usedChars += entry.length + 1;
  }

  return formattedReversed.reverse().join("\n");
}

module.exports = {
  buildVoiceRoomMemory,
  DEFAULT_VOICE_ROOM_MEMORY_CHARS,
};
