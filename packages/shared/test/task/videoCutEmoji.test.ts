import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asValue } from "awilix";

vi.mock("../../src/task/emojiRender.js", () => ({
  resolveEmojiRenderEnvironment: vi.fn((options: any) => ({
    rendererDir: options.rendererPath,
    pythonPath: options.pythonPath,
    scriptPath: options.scriptPath,
    ffmpegPath: options.ffmpegPath,
    ffprobePath: options.ffprobePath,
  })),
  addEmojiRenderTask: vi.fn((options: any) => ({ taskId: "emoji-task", options })),
}));

import { appConfig } from "../../src/config.js";
import { container } from "../../src/index.js";
import { addEmojiRenderTask, resolveEmojiRenderEnvironment } from "../../src/task/emojiRender.js";
import { cut } from "../../src/task/video.js";

const tempDirs: string[] = [];

const presetConfig = {
  fontname: "SimHei",
  fontsize: 33,
  bold: true,
  opacity100: 80,
  outline: 2,
  resolution: [1920, 1080],
  resolutionResponsive: true,
  fontSizeResponsive: true,
  fontSizeResponsiveParams: [
    [1080, 40],
    [1620, 56],
  ],
  displayarea: 1,
  scrollarea: 0.9,
  scrolltime: 12,
  "top-margin": 0,
};

afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "blt-cut-emoji-"));
  tempDirs.push(dir);
  appConfig.init(path.join(dir, "appConfig.json"), {});
  appConfig.set("emojiDMRenderPath", "C:/renderer");
  appConfig.set("emojiDMRenderPythonPath", "C:/python/python.exe");
  appConfig.set("tool.videoCut.danmuPresetId", "custom-danmu");
  const presetGet = vi.fn(async (id: string) => ({
    id,
    name: "测试弹幕",
    config: presetConfig,
  }));
  container.register({
    globalConfig: asValue({
      defaultFfmpegPath: "ffmpeg",
      defaultFfprobePath: "ffprobe",
      defaultDanmakuFactoryPath: "DanmakuFactory",
      defaultMesioPath: "mesio",
      defaultBililiveRecorderPath: "BililiveRecorder",
      defaultAudioWaveformPath: "audiowaveform",
      emojiRenderScriptPath: "C:/scripts/adapter.py",
    }),
    danmuPreset: asValue({ get: presetGet }),
  });
  return { dir, presetGet };
}

describe("cut 彩色表情导出", () => {
  it("勾选彩色表情时立即创建 EmojiDMRender 任务并传递切片参数", async () => {
    const { dir, presetGet } = await setup();
    const output = path.join(dir, "out.mp4");
    const ffmpegOptions = {
      encoder: "libx264",
      audioCodec: "copy",
      ss: 10,
      to: 20,
      resetResolution: true,
      resolutionWidth: 1920,
      resolutionHeight: 1080,
      subtitleOptions: { fontSize: 30 },
    };

    const task = await cut(
      {
        videoFilePath: "video.mp4",
        assFilePath: "danmu.ass",
        subtitlePath: "subtitle.srt",
        danmuXmlPath: "danmu.xml",
      },
      output,
      ffmpegOptions as any,
      { override: true, saveType: 1, removeSubtitle: true, colorEmoji: true },
    );

    expect(task).toEqual(expect.objectContaining({ taskId: "emoji-task" }));
    expect(resolveEmojiRenderEnvironment).toHaveBeenCalledWith({
      rendererPath: "C:/renderer",
      pythonPath: "C:/python/python.exe",
      scriptPath: "C:/scripts/adapter.py",
      ffmpegPath: "ffmpeg",
      ffprobePath: "ffprobe",
    });
    expect(addEmojiRenderTask).toHaveBeenCalledOnce();
    expect(presetGet).toHaveBeenCalledWith("custom-danmu");
    expect((addEmojiRenderTask as any).mock.calls[0][0]).toMatchObject({
      name: "压制任务:out",
      outputPath: output,
      videoPath: "video.mp4",
      xmlPath: "danmu.xml",
      assPath: undefined,
      subtitlePath: "subtitle.srt",
      subtitleOptions: { fontSize: 30 },
      danmuConfig: presetConfig,
      clipStart: 10,
      clipEnd: 20,
      ffmpegOptions,
      override: true,
      removeSubtitle: true,
    });
  });

  it("没有 XML 时使用 ASS 作为降级弹幕来源", async () => {
    const { dir } = await setup();
    const output = path.join(dir, "out.mp4");

    await cut(
      {
        videoFilePath: "video.mp4",
        assFilePath: "danmu.ass",
        subtitlePath: "subtitle.srt",
        danmuXmlPath: "origin.ass",
      },
      output,
      { encoder: "libx264", audioCodec: "copy", ss: 0, to: 5 } as any,
      { override: true, saveType: 1, colorEmoji: true },
    );

    expect((addEmojiRenderTask as any).mock.calls[0][0]).toMatchObject({
      xmlPath: undefined,
      assPath: "origin.ass",
      clipStart: 0,
      clipEnd: 5,
    });
  });
});
