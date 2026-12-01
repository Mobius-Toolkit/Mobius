const inventedLines = [
  "thank you.",
  "thank you!",
  "thank you",
  "thanks for watching!",
  "thanks for watching.",
  "thank you for watching.",
  "thank you for watching!",
  "[blank_audio]",
];

const inventedPrefixes = ["titulky vytvořil", "subtitles by"];

const invented = (line: string) => {
  const lower = line.trim().toLowerCase();
  return (
    inventedLines.includes(lower) || inventedPrefixes.some((prefix) => lower.startsWith(prefix))
  );
};

// Whisper gives these lines for silence or at the end of a recording.
export const withoutInventedLines = (text: string) => {
  const lines = text.split("\n");
  while (lines.length > 0) {
    const last = (lines.at(-1) ?? "").trim();
    if (last !== "" && !invented(last)) {
      break;
    }
    lines.pop();
  }
  return lines.join("\n").trim();
};

export const withoutInventedSegments = <S extends { readonly text: string }>(
  segments: ReadonlyArray<S>,
) => {
  const kept = [...segments];
  while (kept.length > 0) {
    const last = (kept.at(-1)?.text ?? "").trim();
    if (last !== "" && !invented(last)) {
      break;
    }
    kept.pop();
  }
  return kept;
};
