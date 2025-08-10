// server.js
const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const archiver = require("archiver");
const cors = require("cors");

let ffmpegCmd = "ffmpeg";
try {
  ffmpegCmd = require("ffmpeg-static"); // path to static binary if present
  console.log("Using ffmpeg-static at", ffmpegCmd);
} catch (e) {
  console.log(
    "ffmpeg-static not installed or not found, will try system ffmpeg"
  );
}

const app = express();
app.use(cors());
app.use(express.static("public"));

const UPLOADS = path.join(__dirname, "uploads");
const OUTPUT = path.join(__dirname, "output_videos");
[UPLOADS, OUTPUT].forEach((d) => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS),
  filename: (req, file, cb) =>
    cb(null, Date.now() + "_" + file.originalname.replace(/\s+/g, "_")),
});
const upload = multer({ storage, limits: { fileSize: 200 * 1024 * 1024 } }); // 200MB limit

function checkFFmpeg() {
  const res = spawnSync(ffmpegCmd, ["-version"]);
  return res.status === 0;
}

function sanitizeDrawText(s) {
  if (!s) return "";
  return s.replace(/:/g, "\\:").replace(/'/g, "\\'").replace(/"/g, '\\"');
}

function createVideo({
  quote,
  author,
  audioPath,
  fontPath,
  duration = 10,
  outPath,
}) {
  const intermediate = path.join(
    path.dirname(outPath),
    "intermediate_" + path.basename(outPath)
  );
  const q = sanitizeDrawText(quote || "");
  const a = sanitizeDrawText(author ? `- ${author}` : "");

  const draw1 = fontPath
    ? `drawtext=fontfile='${fontPath}':text='${q}':fontcolor=white:fontsize=50:x=(w-text_w)/2:y=(h-text_h)/2`
    : `drawtext=text='${q}':fontcolor=white:fontsize=50:x=(w-text_w)/2:y=(h-text_h)/2`;

  const draw2 = fontPath
    ? `drawtext=fontfile='${fontPath}':text='${a}':fontcolor=white:fontsize=30:x=(w-text_w)/2:y=(h-text_h)/2+60`
    : `drawtext=text='${a}':fontcolor=white:fontsize=30:x=(w-text_w)/2:y=(h-text_h)/2+60`;

  const vf = `${draw1},${draw2}`;

  const args1 = [
    "-f",
    "lavfi",
    "-i",
    `color=c=black:s=1080x1920:d=${duration}`,
    "-vf",
    vf,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-t",
    `${duration}`,
    intermediate,
  ];
  const res1 = spawnSync(ffmpegCmd, args1, { stdio: "inherit" });
  if (res1.status !== 0) throw new Error("ffmpeg step1 failed");

  const args2 = [
    "-i",
    intermediate,
    "-i",
    audioPath,
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-shortest",
    outPath,
  ];
  const res2 = spawnSync(ffmpegCmd, args2, { stdio: "inherit" });
  if (res2.status !== 0) throw new Error("ffmpeg step2 failed");

  try {
    fs.unlinkSync(intermediate);
  } catch (e) {
    /* ignore */
  }
}

// GET / -> simple page
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// POST /generate -> uploads: quotesFile (1), audios (multiple), font (optional)
app.post(
  "/generate",
  upload.fields([
    { name: "quotesFile", maxCount: 1 },
    { name: "audios", maxCount: 20 },
    { name: "font", maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      if (!checkFFmpeg())
        return res
          .status(500)
          .json({ error: "FFmpeg is not available in this environment." });

      const quotesFile = req.files["quotesFile"] && req.files["quotesFile"][0];
      const audioFiles = (req.files["audios"] || []).map((f) => f.path);
      const fontFile =
        req.files["font"] && req.files["font"][0] && req.files["font"][0].path;

      if (!quotesFile)
        return res.status(400).json({ error: "quotesFile is required." });
      if (!audioFiles.length)
        return res
          .status(400)
          .json({ error: "At least one audio file required." });

      const quotesRaw = fs
        .readFileSync(quotesFile.path, "utf-8")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);

      const generated = [];
      for (let i = 0; i < quotesRaw.length; i++) {
        const line = quotesRaw[i];
        const parts = line.split(" - ");
        const quote = parts[0] ? parts[0].trim() : "";
        const author = parts[1] ? parts[1].trim() : "";
        const audioPath =
          audioFiles[Math.floor(Math.random() * audioFiles.length)];
        const outFile = path.join(OUTPUT, `video_${Date.now()}_${i + 1}.mp4`);
        try {
          createVideo({
            quote,
            author,
            audioPath,
            fontPath: fontFile,
            outPath: outFile,
          });
          generated.push(outFile);
        } catch (err) {
          console.error("Error creating video for line", i, err);
        }
      }

      if (!generated.length)
        return res.status(500).json({ error: "No videos generated." });

      const zipName = `videos_${Date.now()}.zip`;
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename=${zipName}`);

      const archive = archiver("zip", { zlib: { level: 9 } });
      archive.on("error", (err) => {
        throw err;
      });
      archive.pipe(res);
      generated.forEach((f) => archive.file(f, { name: path.basename(f) }));
      await archive.finalize();
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: err.message || "Server error" });
    }
  }
);

// endpoints to list and download outputs
app.get("/outputs", (req, res) => {
  const files = fs
    .readdirSync(OUTPUT)
    .filter((f) => f.endsWith(".mp4"))
    .map((f) => ({ name: f, url: `/download/${encodeURIComponent(f)}` }));
  res.json(files);
});

app.get("/download/:file", (req, res) => {
  const file = path.join(OUTPUT, req.params.file);
  if (!fs.existsSync(file)) return res.status(404).send("Not found");
  res.download(file);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server listening on port ${PORT}`));
