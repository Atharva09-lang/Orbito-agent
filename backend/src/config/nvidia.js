
import OpenAI from "openai";
import "./environment.js";

let nvidia = null;

export function getNvidiaClient() {
  if (!nvidia) {
    const apiKey = process.env.NVIDIA_API_KEY;

    if (!apiKey) {
      const error = new Error("NVIDIA_API_KEY is missing from environment variables.");
      error.code = "NVIDIA_NOT_CONFIGURED";
      error.status = 503;
      throw error;
    }

    nvidia = new OpenAI({
      apiKey,
      baseURL: "https://integrate.api.nvidia.com/v1"
    });
  }

  return nvidia;
}
