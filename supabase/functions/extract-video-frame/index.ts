import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    const { videoUrl, maxDimension, quality } = await req.json();
    if (!videoUrl) {
      return new Response(JSON.stringify({ error: "videoUrl is required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // SSRF guard: only allow fetching from Supabase Storage URLs to prevent
    // the server from being used as a proxy to arbitrary internal endpoints.
    try {
      const parsed = new URL(videoUrl);
      if (!parsed.hostname.endsWith('.supabase.co') && !parsed.hostname.endsWith('.supabase.in')) {
        return new Response(JSON.stringify({ error: "Only Supabase Storage URLs are allowed" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    } catch {
      return new Response(JSON.stringify({ error: "Invalid video URL" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 60000);

    let videoBytes: Uint8Array;
    try {
      const resp = await fetch(videoUrl, { signal: controller.signal });
      if (!resp.ok) throw new Error(`Failed to download video: ${resp.status}`);
      const buf = await resp.arrayBuffer();
      videoBytes = new Uint8Array(buf);
    } finally {
      clearTimeout(timeoutId);
    }

    const randSuffix = Math.random().toString(36).slice(2, 8);
    // Derive the file extension from the video URL so ffmpeg gets the
    // correct container format hint. A .mp4 extension on a WebM file
    // can cause ffmpeg to fail or produce corrupt output.
    const urlExt = videoUrl.match(/\.(webm|mov|avi|mkv|m4v)(\?|$)/i)?.[1]?.toLowerCase() || 'mp4';
    const tempVideoPath = `/tmp/input-video-${Date.now()}-${randSuffix}.${urlExt}`;
    const tempFramePath = `/tmp/frame-${Date.now()}-${randSuffix}.jpg`;
    await Deno.writeFile(tempVideoPath, videoBytes);
    videoBytes = new Uint8Array(0);

    const dim = maxDimension || 1080;
    const qual = quality || 0.7;

    const ffmpegArgs = [
      "-i", tempVideoPath,
      "-ss", "0.5",
      "-frames:v", "1",
      "-vf", `scale='if(gt(iw,ih),${dim},-2)':'if(gt(iw,ih),-2,${dim})'`,
      "-q:v", String(Math.max(1, Math.round((1 - qual) * 31))),
      "-y",
      tempFramePath,
    ];

    const command = new Deno.Command("ffmpeg", {
      args: ffmpegArgs,
      stdout: "piped",
      stderr: "piped",
    });
    const { code, stderr } = await command.output();

    await Deno.remove(tempVideoPath).catch(() => {});

    if (code !== 0) {
      const stderrText = new TextDecoder().decode(stderr);
      throw new Error(`ffmpeg failed: ${stderrText.slice(0, 500)}`);
    }

    const frameBytes = await Deno.readFile(tempFramePath);
    await Deno.remove(tempFramePath).catch(() => {});

    let frameBase64 = '';
    const B64_CHUNK = 8192;
    for (let i = 0; i < frameBytes.length; i += B64_CHUNK) {
      const chunk = frameBytes.subarray(i, Math.min(i + B64_CHUNK, frameBytes.length));
      let bin = '';
      for (let j = 0; j < chunk.length; j++) {
        bin += String.fromCharCode(chunk[j]);
      }
      frameBase64 += btoa(bin);
    }

    let frameUrl = "";
    if (supabaseUrl && serviceRoleKey) {
      const fileName = `frame-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
      const uploadResp = await fetch(`${supabaseUrl}/storage/v1/object/scans/${fileName}`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${serviceRoleKey}`,
          "Content-Type": "image/jpeg",
          "x-upsert": "false",
        },
        body: frameBytes,
      });
      if (uploadResp.ok) {
        frameUrl = `${supabaseUrl}/storage/v1/object/public/scans/${fileName}`;
      }
    }

    return new Response(
      JSON.stringify({ base64: frameBase64, mimeType: "image/jpeg", frameUrl }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : "Frame extraction failed" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});

// jwt-gated per config.toml
