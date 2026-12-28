import { execFileSync } from "node:child_process";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { EmojiRenderTask } from "../../src/task/emojiRender.js";
import { TaskType } from "../../src/enum.js";
import { appConfig } from "../../src/config.js";

const rendererPath = process.env.COLOR_EMOJI_RENDERER;
const pythonPath = process.env.COLOR_EMOJI_PYTHON;
const ffmpegPath = process.env.COLOR_EMOJI_FFMPEG;
const ffprobePath =
  process.env.COLOR_EMOJI_FFPROBE ||
  (ffmpegPath ? ffmpegPath.replace(/ffmpeg(\.exe)?$/i, "ffprobe$1") : undefined);
const adapterPath = path.resolve("packages/app/resources/scripts/emoji_dm_render_adapter.py");
const enabled = Boolean(rendererPath && pythonPath && ffmpegPath && ffprobePath);

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

describe.skipIf(!enabled)("EmojiDMRender 切片集成", () => {
  it("通过真实渲染器输出包含平台表情和 Unicode Emoji 的彩色视频", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "blt-emoji-dm-it-"));
    tempDirs.push(dir);

    const src = path.join(dir, "src.mp4");
    execFileSync(
      ffmpegPath!,
      [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=640x360:r=25:d=4",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=48000:cl=stereo",
        "-shortest",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        src,
      ],
      { windowsHide: true },
    );

    // 组装一个只包含渲染器代码与测试表情包的临时 EmojiDMRender 目录。
    const rendererDir = path.join(dir, "EmojiDMRender");
    await fs.copy(path.join(rendererPath!, "DMR"), path.join(rendererDir, "DMR"));
    const dogPath = path.join(rendererDir, "emoji_pack", "bilibili", "dog.png");
    await fs.ensureDir(path.dirname(dogPath));
    execFileSync(
      ffmpegPath!,
      ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", dogPath],
      { windowsHide: true },
    );

    const xmlPath = path.join(dir, "danmu.xml");
    await fs.writeFile(
      xmlPath,
      [
        '<?xml version="1.0" encoding="utf-8"?>',
        "<i>",
        '<d p="1.2,1,25,16777215,0,0,0,0" user="tester" uid="1">[dog] 彩色😀</d>',
        '<d p="1.6,1,25,16777215,0,0,0,0" user="tester2" uid="2">🎉🌈</d>',
        "</i>",
      ].join("\n"),
      "utf8",
    );

    const outputPath = path.join(dir, "out.mp4");
    appConfig.init(path.join(dir, "appConfig.json"), {});
    const messages: string[] = [];
    const task = new EmojiRenderTask({
      name: "压制任务:it",
      outputPath,
      videoPath: src,
      xmlPath,
      clipStart: 1,
      clipEnd: 3.5,
      ffmpegOptions: {
        encoder: "libx264",
        audioCodec: "aac",
        crf: 23,
        preset: "ultrafast",
        resetResolution: true,
        resolutionWidth: 1280,
        resolutionHeight: 720,
      },
      override: true,
      environment: {
        rendererDir,
        pythonPath: pythonPath!,
        scriptPath: adapterPath,
        ffmpegPath: ffmpegPath!,
        ffprobePath: ffprobePath!,
      },
    });
    expect(task.type).toBe(TaskType.ffmpeg);
    expect(task.action).toContain("kill");

    const done = new Promise<void>((resolve, reject) => {
      task.on("task-end", () => resolve());
      task.on("task-error", ({ error }) => reject(new Error(error)));
      task.on("task-progress", () => {
        messages.push(task.custsomProgressMsg);
      });
    });
    task.exec();
    expect(task.status).toBe("running");
    await done;

    expect(task.status).toBe("completed");
    expect(task.progress).toBe(100);
    expect(messages.some((message) => message.startsWith("EmojiDMRender"))).toBe(true);
    expect(await fs.pathExists(outputPath)).toBe(true);

    const framePath = path.join(dir, "frame.png");
    execFileSync(
      ffmpegPath!,
      ["-v", "error", "-y", "-ss", "1.0", "-i", outputPath, "-frames:v", "1", framePath],
      { windowsHide: true },
    );
    const image = await loadImage(await fs.readFile(framePath));
    const ctx = createCanvas(image.width, image.height).getContext("2d");
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    let red = 0;
    let colorful = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i],
        g = pixels[i + 1],
        b = pixels[i + 2];
      if (r > 160 && g < 90 && b < 90) red += 1;
      if (r > 150 && g > 80 && b < 120 && Math.abs(r - g) > 20) colorful += 1;
    }
    // 红色方块来自本地表情包 [dog]，其他彩色像素来自 Unicode Emoji。
    expect(red).toBeGreaterThan(100);
    expect(colorful).toBeGreaterThan(20);
  }, 240000);
});
