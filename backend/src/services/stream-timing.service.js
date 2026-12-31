export function createStreamTimer(provider, model, purpose) {
  const startTime = performance.now();

  let firstTokenTime = null;
  let lastTokenTime = null;
  let totalChunks = 0;
  let totalChunkGap = 0;
  let maxChunkGap = 0;

  return {
    recordChunk() {
      const now = performance.now();

      if (firstTokenTime === null) {
        firstTokenTime = now;
      }

      if (lastTokenTime !== null) {
        const gap = now - lastTokenTime;

        totalChunkGap += gap;
        maxChunkGap = Math.max(maxChunkGap, gap);
      }

      lastTokenTime = now;
      totalChunks++;
    },

    log(status = "success") {
      const endTime = performance.now();

      const firstTokenDelay = firstTokenTime === null
        ? null
        : firstTokenTime - startTime;

      const averageChunkGap = totalChunks > 1
        ? totalChunkGap / (totalChunks - 1)
        : 0;

      console.log(
        [
          `[${provider} Stream Timing] ${status.toUpperCase()}`,
          `  model: ${model}`,
          `  purpose: ${purpose}`,
          `  total time: ${Math.round(endTime - startTime)}ms`,
          `  first token delay: ${
            firstTokenDelay === null
              ? "no token received"
              : `${Math.round(firstTokenDelay)}ms`
          }`,
          `  total chunks: ${totalChunks}`,
          `  average chunk gap: ${Math.round(averageChunkGap)}ms`,
          `  maximum chunk gap: ${Math.round(maxChunkGap)}ms`
        ].join("\n")
      );
    }
  };
}