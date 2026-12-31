import OpenAI from "openai";
import "./environment.js";

let gemini = null;

export function getGeminiClient() {
    if(!gemini) {
        const apiKey = process.env.GEMINI_API_KEY;

        if(!apiKey) {
            const error = new Error("GEMINI_API_KEY is missing from environment variables.");
            error.code = "GEMINI_NOT_CONFIGURED";
            error.status = 503;
            throw error;
        }

        gemini = new OpenAI({
            apiKey,
            baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/"
        });
    }
    return gemini;
}