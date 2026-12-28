import fs from "fs-extra";
import path from "node:path";
import download from "download";
import { SingleBar } from "cli-progress";
import JSZip from "jszip";

const BIN_DIR = path.join("packages", "app", "resources", "bin");

function ensureWindowsX64() {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("当前版本仅支持 Windows x64，无法在其他平台安装二进制依赖");
  }
}

async function unzip(zipFile, destination, pick = (name) => name) {
  const zip = new JSZip();
  const data = await zip.loadAsync(fs.readFileSync(zipFile));
  await Promise.all(
    Object.keys(data.files).map(async (filename) => {
      const file = data.files[filename];
      if (file.dir) return;
      const target = pick(filename);
      if (!target || target.startsWith("..") || path.isAbsolute(target)) return;
      const content = await file.async("nodebuffer");
      const filePath = path.join(destination, target);
      fs.ensureDirSync(path.dirname(filePath));
      fs.writeFileSync(filePath, content);
    }),
  );
  console.log("解压成功");
}

async function downloadFile(url, desc, options = {}) {
  const downloader = download(url, desc, options);
  const progressBar = new SingleBar({
    format: "下载进度 |{bar}| {percentage}% | ETA: {eta}s",
    barCompleteChar: "\u2588",
    barIncompleteChar: "\u2591",
    hideCursor: true,
  });
  progressBar.start(100, 0);
  downloader.on("downloadProgress", (progress) => {
    progressBar.update(progress.percent * 100);
  });
  downloader.on("error", (err) => {
    console.error(err);
  });
  downloader.on("end", () => {
    console.log("\n下载成功");
  });
  try {
    await downloader;
  } finally {
    progressBar.stop();
  }
}

async function downloadWindowsZip(url, filename) {
  await downloadFile(url, ".", { filename });
  return path.resolve(filename);
}

/** FFmpeg / ffprobe：使用 BtbN 的 Windows x64 静态构建。 */
async function downloadFfmpeg() {
  const zipFile = await downloadWindowsZip(
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
    "ffmpeg-win64.zip",
  );
  await unzip(zipFile, BIN_DIR, (name) => {
    const match = name.match(/(?:^|\/)bin\/(ffmpeg|ffprobe)\.exe$/i);
    return match ? match[1] + ".exe" : null;
  });
  await fs.remove(zipFile);
}

/** mesio 录制工具。 */
async function downloadMesio() {
  const url =
    "https://github.com/hua0512/rust-srec/releases/download/mesio-v0.9.0/mesio-x86_64-pc-windows-msvc.exe";
  await downloadFile(url, BIN_DIR, { filename: "mesio.exe" });
}

/** BililiveRecorder CLI。 */
async function downloadBililiveRecorder() {
  const zipFile = await downloadWindowsZip(
    "https://github.com/BililiveRecorder/BililiveRecorder/releases/download/v2.20.0/BililiveRecorder-CLI-win-x64.zip",
    "BililiveRecorder-cli-win-x64.zip",
  );
  await unzip(zipFile, BIN_DIR);
  await fs.remove(zipFile);
}

/** audiowaveform。 */
async function downloadAudioWaveform() {
  const zipFile = await downloadWindowsZip(
    "https://github.com/bbc/audiowaveform/releases/download/1.10.2/audiowaveform-1.10.2-win64.zip",
    "audiowaveform-win64.zip",
  );
  await unzip(zipFile, BIN_DIR);
  await fs.remove(zipFile);
}

/** DanmakuFactory CLI（hihkm 上游 dev 构建，包含 biliLive-tools 使用的扩展参数）。 */
async function downloadDanmakuFactory() {
  const zipFile = await downloadWindowsZip(
    "https://github.com/hihkm/DanmakuFactory/releases/download/dev/DanmakuFactory-dev-windows-x64-CLI.zip",
    "DanmakuFactory-win64.zip",
  );
  await unzip(zipFile, BIN_DIR, (name) => {
    const base = path.basename(name).toLowerCase();
    if (base === "danmakufactory.exe") return "DanmakuFactory.exe";
    return null;
  });
  await fs.remove(zipFile);
}

async function main() {
  ensureWindowsX64();
  await fs.ensureDir(BIN_DIR);
  await downloadFfmpeg();
  await downloadMesio();
  await downloadBililiveRecorder();
  await downloadAudioWaveform();
  await downloadDanmakuFactory();
  console.log("Windows x64 二进制依赖安装完成");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
