
import "dotenv/config";
import { streamResponse } from "../src/services/llm.service.js";

const messages = [
  {
    role: "user",
    content: "Explain dynamic programming in 3 short sentences."
  }
];

console.log("\nStarting Groq streaming test...\n");

try {
  const result = await streamResponse(
    messages,
    (chunk) => process.stdout.write(chunk)
  );

  console.log("\n\n--- Stream completed ---");
  console.log("Finish reason:", result.finishReason);
  console.log("Usage:", result.usage);
} catch (error) {
  console.error("\nStreaming test failed:", error.message);
  process.exitCode = 1;
}
