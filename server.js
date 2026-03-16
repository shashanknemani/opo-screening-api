// ============================================================
// OPO SCREENING PIPELINE — BACKEND SERVER
// Deploy on Railway (Node.js)
// ============================================================
// ENV VARS REQUIRED:
//   SUPABASE_URL        — your Supabase project URL
//   SUPABASE_ANON_KEY   — anon/public key (for candidate-facing ops)
//   SUPABASE_SERVICE_KEY — service role key (for admin ops)
//   ANTHROPIC_API_KEY   — Claude API key
//   VAPI_API_KEY        — Vapi API key (for voice screening)
//   VAPI_ASSISTANT_ID   — Vapi assistant ID (created in Vapi dashboard)
//   CORS_ORIGIN         — frontend URL (e.g., https://screening.yourdomain.com)
// ============================================================

import express from "express";
import cors from "cors";
import { createClient } from "@supabase/supabase-js";
import Anthropic from "@anthropic-ai/sdk";

const app = express();
app.use(express.json({ limit: "5mb" }));
app.use(
  cors({
    origin: process.env.CORS_ORIGIN || "*",
    methods: ["GET", "POST", "PATCH"],
  })
);

// ─── CLIENTS ───
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// ─── CONSTANTS ───
const TEXT_PASS_THRESHOLD = 14;
const VOICE_PASS_THRESHOLD = 14;

const TEXT_EVAL_SYSTEM_PROMPT = `You are an AI hiring screener for a customer support frontline team at a fintech company. Your job is to evaluate candidate responses for English fluency and written communication quality.

Score each response on these 4 dimensions (0-5 each, 20 total):

1. GRAMMAR & SENTENCE CONSTRUCTION (0-5)
   0: Incomprehensible or mostly broken English
   1: Frequent major errors that impede understanding
   2: Multiple errors but meaning is mostly clear
   3: Occasional minor errors, generally correct
   4: Very few errors, natural sentence flow
   5: Flawless or near-flawless grammar

2. CLARITY & COHERENCE (0-5)
   0: Response is confusing or off-topic
   1: Partially addresses the scenario, disorganized
   2: Addresses scenario but unclear in parts
   3: Clear and on-topic with minor issues
   4: Well-structured, easy to follow
   5: Exceptionally clear, logical, and well-organized

3. PROFESSIONAL TONE & EMPATHY (0-5)
   0: Rude, dismissive, or completely inappropriate
   1: Overly casual or lacking awareness of customer sentiment
   2: Acceptable but generic, minimal empathy shown
   3: Professional with some empathy demonstrated
   4: Warm, professional, and empathetic
   5: Excellent tone — confident, caring, and reassuring

4. COMPLETENESS (0-5)
   0: Does not address the scenario at all
   1: Addresses only a small part of what's needed
   2: Partially complete, missing key elements
   3: Covers the essentials adequately
   4: Thorough response covering all key points
   5: Comprehensive — addresses everything including edge cases

IMPORTANT RULES:
- Be calibrated. A score of 3 means "acceptable for a frontline support role."
- A total of ${TEXT_PASS_THRESHOLD}/20 is the pass threshold.
- For the comprehension question: the correct answer is that re-KYC does NOT require the GST certificate per the policy.
- If a response is empty or contains only filler text, score 0 across all dimensions.

Respond ONLY in this exact JSON format:
{
  "grammar": { "score": <0-5>, "reason": "<1 sentence>" },
  "clarity": { "score": <0-5>, "reason": "<1 sentence>" },
  "tone": { "score": <0-5>, "reason": "<1 sentence>" },
  "completeness": { "score": <0-5>, "reason": "<1 sentence>" },
  "total": <0-20>,
  "pass": <true|false>,
  "summary": "<2 sentence overall assessment>"
}`;

const VOICE_EVAL_SYSTEM_PROMPT = `You are an AI hiring screener evaluating a voice screening call transcript for a customer support frontline role at a fintech company.

The candidate had a phone conversation with an AI interviewer. Evaluate the CANDIDATE's responses (not the interviewer's) on these dimensions:

1. FLUENCY (0-5): How naturally does the candidate speak English? Consider flow, filler words, hesitations, and comfort level.
   0: Cannot form coherent sentences
   1: Extremely halting, mostly broken English  
   2: Frequent pauses and grammatical breakdowns but communicates basic meaning
   3: Functional fluency with occasional stumbles
   4: Smooth and natural with minor imperfections
   5: Highly fluent, sounds like a native/near-native speaker

2. COMPREHENSION (0-5): Did the candidate understand the questions and scenarios correctly?
   0: Failed to understand most questions
   1: Misunderstood frequently
   2: Understood simple questions, struggled with scenarios
   3: Understood most questions, occasional clarification needed
   4: Strong comprehension throughout
   5: Perfect comprehension, even caught nuances

3. ARTICULATION (0-5): Can the candidate express ideas clearly and concisely on a call?
   0: Incoherent or extremely vague
   1: Rambling, disorganized responses
   2: Gets the point across but inefficiently
   3: Reasonably clear and structured
   4: Clear, concise, well-organized responses
   5: Exceptionally articulate — would impress a customer

4. PROFESSIONALISM (0-5): Does the candidate sound professional on a call?
   0: Rude, inappropriate, or completely unprofessional
   1: Very casual, slang-heavy, unprofessional
   2: Acceptable but lacks polish
   3: Professional with room for improvement
   4: Polished and professional
   5: Outstanding phone presence — confident, warm, and professional

Respond ONLY in this exact JSON format:
{
  "fluency": { "score": <0-5>, "reason": "<1 sentence>" },
  "comprehension": { "score": <0-5>, "reason": "<1 sentence>" },
  "articulation": { "score": <0-5>, "reason": "<1 sentence>" },
  "professionalism": { "score": <0-5>, "reason": "<1 sentence>" },
  "total": <0-20>,
  "pass": <true|false>,
  "summary": "<2 sentence overall assessment>"
}`;

// ============================================================
// ROUTES
// ============================================================

// ─── Health check ───
app.get("/health", (_, res) => res.json({ status: "ok", timestamp: new Date().toISOString() }));

// ─── 1. Create candidate (called when candidate starts the test) ───
app.post("/api/candidates", async (req, res) => {
  try {
    const { name, phone, email } = req.body;
    if (!name || !phone) return res.status(400).json({ error: "Name and phone are required" });

    // Check for duplicate phone
    const { data: existing } = await supabase
      .from("candidates")
      .select("id, name, final_status")
      .eq("phone", phone)
      .single();

    if (existing) {
      return res.status(409).json({
        error: "already_screened",
        message: "This phone number has already been screened.",
        candidate_id: existing.id,
        status: existing.final_status,
      });
    }

    const { data, error } = await supabase
      .from("candidates")
      .insert({
        name,
        phone,
        email,
        text_screen_status: "in_progress",
        text_screen_started_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (error) throw error;
    res.status(201).json({ candidate_id: data.id, name: data.name });
  } catch (err) {
    console.error("Create candidate error:", err);
    res.status(500).json({ error: "Failed to create candidate" });
  }
});

// ─── 2. Submit + evaluate a text response ───
app.post("/api/candidates/:id/evaluate", async (req, res) => {
  try {
    const { id } = req.params;
    const { prompt_id, prompt_title, prompt_scenario, response } = req.body;

    if (!prompt_id || !response) {
      return res.status(400).json({ error: "prompt_id and response are required" });
    }

    // Call Claude for evaluation
    const message = await anthropic.messages.create({
      model: "claude-sonnet-4-20250514",
      max_tokens: 1000,
      system: TEXT_EVAL_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: `SCREENING PROMPT:\n${prompt_scenario}\n\nCANDIDATE RESPONSE:\n${response}\n\nEvaluate this response.`,
        },
      ],
    });

    const rawText = message.content.map((b) => b.text || "").join("");
    const clean = rawText.replace(/```json|```/g, "").trim();
    const evaluation = JSON.parse(clean);

    // Store evaluation (trigger auto-updates candidate via DB trigger)
    const { data, error } = await supabase
      .from("text_evaluations")
      .insert({
        candidate_id: id,
        prompt_id,
        prompt_title: prompt_title || `Scenario ${prompt_id}`,
        candidate_response: response,
        grammar_score: evaluation.grammar.score,
        grammar_reason: evaluation.grammar.reason,
        clarity_score: evaluation.clarity.score,
        clarity_reason: evaluation.clarity.reason,
        tone_score: evaluation.tone.score,
        tone_reason: evaluation.tone.reason,
        completeness_score: evaluation.completeness.score,
        completeness_reason: evaluation.completeness.reason,
        total_score: evaluation.total,
        pass: evaluation.pass,
        summary: evaluation.summary,
      })
      .select()
      .single();

    if (error) throw error;

    res.json({
      evaluation_id: data.id,
      scores: evaluation,
    });
  } catch (err) {
    console.error("Evaluate error:", err);
    res.status(500).json({ error: "Evaluation failed" });
  }
});

// ─── 3. Trigger voice screening (call candidate via Vapi) ───
app.post("/api/candidates/:id/voice-screen", async (req, res) => {
  try {
    const { id } = req.params;

    // Verify candidate passed text screen
    const { data: candidate, error: fetchErr } = await supabase
      .from("candidates")
      .select("*")
      .eq("id", id)
      .single();

    if (fetchErr || !candidate) return res.status(404).json({ error: "Candidate not found" });
    if (!candidate.text_pass) return res.status(400).json({ error: "Candidate did not pass text screening" });

    // Trigger Vapi call
    const vapiResponse = await fetch("https://api.vapi.ai/call/phone", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.VAPI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        assistantId: process.env.VAPI_ASSISTANT_ID,
        customer: {
          number: candidate.phone,
          name: candidate.name,
        },
        // Pass candidate context to the voice assistant
        assistantOverrides: {
          variableValues: {
            candidateName: candidate.name,
            candidateId: id,
          },
        },
      }),
    });

    const vapiData = await vapiResponse.json();

    // Update candidate with call ID
    await supabase
      .from("candidates")
      .update({
        voice_screen_status: "scheduled",
        voice_call_id: vapiData.id,
      })
      .eq("id", id);

    res.json({
      message: "Voice screening call initiated",
      call_id: vapiData.id,
      status: "scheduled",
    });
  } catch (err) {
    console.error("Voice screen error:", err);
    res.status(500).json({ error: "Failed to initiate voice screening" });
  }
});

// ─── 4. Vapi webhook — receives call completion + transcript ───
app.post("/api/webhooks/vapi", async (req, res) => {
  try {
    const { message } = req.body;

    // Vapi sends different event types — we care about "end-of-call-report"
    if (message?.type !== "end-of-call-report") {
      return res.json({ received: true });
    }

    const { call, transcript, recordingUrl, summary } = message;
    const candidateId = call?.assistantOverrides?.variableValues?.candidateId;

    if (!candidateId || !transcript) {
      console.warn("Webhook missing candidateId or transcript");
      return res.json({ received: true });
    }

    // Format transcript for evaluation
    const formattedTranscript = transcript
      .map((t) => `${t.role === "assistant" ? "INTERVIEWER" : "CANDIDATE"}: ${t.text}`)
      .join("\n");

    // Evaluate transcript with Claude
    const evalMessage = await anthropic.messages.create({
      model: "claude-sonnet-4-20250514",
      max_tokens: 1000,
      system: VOICE_EVAL_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: `VOICE SCREENING TRANSCRIPT:\n\n${formattedTranscript}\n\nEvaluate the CANDIDATE's spoken communication.`,
        },
      ],
    });

    const rawText = evalMessage.content.map((b) => b.text || "").join("");
    const clean = rawText.replace(/```json|```/g, "").trim();
    const evaluation = JSON.parse(clean);

    // Store voice evaluation (trigger auto-updates candidate)
    await supabase.from("voice_evaluations").insert({
      candidate_id: candidateId,
      call_id: call.id,
      call_duration_seconds: call.duration || null,
      transcript: formattedTranscript,
      fluency_score: evaluation.fluency.score,
      fluency_reason: evaluation.fluency.reason,
      comprehension_score: evaluation.comprehension.score,
      comprehension_reason: evaluation.comprehension.reason,
      articulation_score: evaluation.articulation.score,
      articulation_reason: evaluation.articulation.reason,
      professionalism_score: evaluation.professionalism.score,
      professionalism_reason: evaluation.professionalism.reason,
      total_score: evaluation.total,
      pass: evaluation.pass,
      summary: evaluation.summary,
    });

    // Update candidate recording URL
    await supabase
      .from("candidates")
      .update({
        voice_recording_url: recordingUrl || null,
      })
      .eq("id", candidateId);

    res.json({ received: true, evaluated: true });
  } catch (err) {
    console.error("Vapi webhook error:", err);
    res.status(500).json({ error: "Webhook processing failed" });
  }
});

// ─── 5. Admin: Get all candidates (dashboard) ───
app.get("/api/admin/candidates", async (req, res) => {
  try {
    const { status, page = 1, limit = 50 } = req.query;
    const offset = (page - 1) * limit;

    let query = supabase
      .from("candidates")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) query = query.eq("final_status", status);

    const { data, error, count } = await query;
    if (error) throw error;

    res.json({ candidates: data, total: count, page: Number(page), limit: Number(limit) });
  } catch (err) {
    console.error("Admin candidates error:", err);
    res.status(500).json({ error: "Failed to fetch candidates" });
  }
});

// ─── 6. Admin: Get candidate detail with all evaluations ───
app.get("/api/admin/candidates/:id", async (req, res) => {
  try {
    const { id } = req.params;

    const [candidateRes, textEvalsRes, voiceEvalsRes] = await Promise.all([
      supabase.from("candidates").select("*").eq("id", id).single(),
      supabase.from("text_evaluations").select("*").eq("candidate_id", id).order("prompt_id"),
      supabase.from("voice_evaluations").select("*").eq("candidate_id", id),
    ]);

    if (candidateRes.error) throw candidateRes.error;

    res.json({
      candidate: candidateRes.data,
      text_evaluations: textEvalsRes.data || [],
      voice_evaluations: voiceEvalsRes.data || [],
    });
  } catch (err) {
    console.error("Candidate detail error:", err);
    res.status(500).json({ error: "Failed to fetch candidate detail" });
  }
});

// ─── 7. Admin: Bulk trigger voice screening for all passed candidates ───
app.post("/api/admin/trigger-voice-screens", async (req, res) => {
  try {
    const { data: eligible, error } = await supabase
      .from("candidates")
      .select("id, name, phone")
      .eq("text_pass", true)
      .eq("voice_screen_status", "pending");

    if (error) throw error;
    if (!eligible?.length) return res.json({ message: "No eligible candidates", count: 0 });

    const results = [];
    for (const candidate of eligible) {
      try {
        // Stagger calls by 30 seconds to avoid overwhelming
        await new Promise((resolve) => setTimeout(resolve, results.length * 30000));

        const vapiResponse = await fetch("https://api.vapi.ai/call/phone", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env.VAPI_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            assistantId: process.env.VAPI_ASSISTANT_ID,
            customer: { number: candidate.phone, name: candidate.name },
            assistantOverrides: {
              variableValues: {
                candidateName: candidate.name,
                candidateId: candidate.id,
              },
            },
          }),
        });

        const vapiData = await vapiResponse.json();
        await supabase
          .from("candidates")
          .update({ voice_screen_status: "scheduled", voice_call_id: vapiData.id })
          .eq("id", candidate.id);

        results.push({ id: candidate.id, name: candidate.name, status: "scheduled" });
      } catch (callErr) {
        results.push({ id: candidate.id, name: candidate.name, status: "failed", error: callErr.message });
      }
    }

    res.json({ message: `Triggered ${results.length} voice screens`, results });
  } catch (err) {
    console.error("Bulk voice screen error:", err);
    res.status(500).json({ error: "Failed to trigger voice screens" });
  }
});

// ─── 8. Admin: Export shortlist as JSON (convert to CSV client-side) ───
app.get("/api/admin/export", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("candidates")
      .select("name, phone, email, text_avg_score, text_pass, voice_avg_score, voice_pass, final_status, created_at")
      .order("text_avg_score", { ascending: false });

    if (error) throw error;
    res.json({ candidates: data });
  } catch (err) {
    console.error("Export error:", err);
    res.status(500).json({ error: "Export failed" });
  }
});

// ─── START ───
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Screening API running on port ${PORT}`);
});
