import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appConfig } from "../../src/config.js";
import { APP_DEFAULT_CONFIG } from "../../src/enum.js";
import { genMergeAssMp4Command } from "../../src/task/video.js";
import * as utils from "../../src/utils/index.js";
import type { FfmpegOptions } from "@biliLive-tools/types";

describe("CUDA 弹幕混合", () => {
  const files = {
    videoFilePath: "video.mp4",
    assFilePath: "弹幕.ass",
    outputPath: "output.mp4",
    hotProgressFilePath: undefined,
  };
  const config: FfmpegOptions = { encoder: "h264_nvenc", cudaAssBlend: true, audioCodec: "copy" };
  const videoStream = { index: 0, width: 1920, height: 1080, pix_fmt: "yuv420p" };
  const scale = { resetResolution: true, resolutionWidth: -2, resolutionHeight: 720 };
  const options = { videoStream, startTimestamp: 1670000000 };

  beforeEach(() => {
    vi.spyOn(appConfig, "getAll").mockReturnValue({
      ...APP_DEFAULT_CONFIG,
      customExecPath: true,
      ffmpegPath: "custom ffmpeg",
    });
    vi.spyOn(utils, "supportsCudaAss").mockResolvedValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("自动开启硬解，保留 Windows 路径、编码参数和音频映射", async () => {
    const command = await genMergeAssMp4Command(
      { ...files, assFilePath: "C:\\录制\\test 1.ASS" },
      { ...config, decode: false, preset: "p4", bitrateControl: "CQ", crf: 23 },
      options,
    );
    expect(utils.supportsCudaAss).toHaveBeenCalledWith("custom ffmpeg");
    expect(command._getArguments()).toEqual([
      "-hwaccel",
      "cuda",
      "-hwaccel_output_format",
      "cuda",
      "-i",
      "video.mp4",
      "-y",
      "-filter_complex",
      "[0:v]ass=C\\\\:/录制/test 1.ASS:cuda=1[0:video]",
      "-map",
      "[0:video]",
      "-map",
      "0:a?",
      "-pix_fmt",
      "cuda",
      "-c:v",
      "h264_nvenc",
      "-rc",
      "vbr",
      "-cq",
      "23",
      "-preset",
      "p4",
      "-c:a",
      "copy",
      "output.mp4",
    ]);
  });

  it("AV1 可同时使用 CUDA 弹幕混合和双编码引擎", async () => {
    const command = await genMergeAssMp4Command(
      files,
      { ...config, encoder: "av1_nvenc", splitEncodeMode: 2 },
      options,
    );
    const args = command._getArguments();
    expect(args).toContain("[0:v]ass=弹幕.ass:cuda=1[0:video]");
    expect(args.slice(-5)).toEqual(["-split_encode_mode", "2", "-c:a", "copy", "output.mp4"]);
  });

  it.each([
    [
      "hevc_nvenc",
      "before",
      "[0:v]scale_cuda=-2:720[0:video];[0:video]fps=30[1:video];[1:video]ass=弹幕.ass:cuda=1[2:video]",
    ],
    [
      "av1_nvenc",
      "after",
      "[0:v]fps=30[0:video];[0:video]ass=弹幕.ass:cuda=1[1:video];[1:video]scale_cuda=-2:720[2:video]",
    ],
  ] as const)("%s 硬件缩放 %s 不重复上传和解码", async (encoder, scaleMethod, graph) => {
    const command = await genMergeAssMp4Command(
      files,
      {
        ...config,
        ...scale,
        encoder,
        scaleMethod,
        hardwareScaleFilter: true,
        fps: 30,
        decode: true,
      },
      options,
    );
    const args = command._getArguments();
    expect(args).toContain(graph);
    expect(args.filter((arg) => arg === "-hwaccel")).toHaveLength(1);
  });

  it.each([
    { cudaAssBlend: false },
    { encoder: "libx264" },
    { addTimestamp: true },
    { vf: "hflip;$origin" },
    { extraOptions: "-pix_fmt yuv420p" },
    scale,
    { ...scale, hardwareScaleFilter: true, pkOptimize: true },
  ] satisfies Partial<FfmpegOptions>[])("保留软件滤镜且跳过探测 %j", async (overrides) => {
    const command = await genMergeAssMp4Command(files, { ...config, ...overrides }, options);
    const args = command._getArguments().join(" ");
    expect(args).toContain("subtitles=弹幕.ass");
    expect(args).not.toContain("cuda");
    expect(utils.supportsCudaAss).not.toHaveBeenCalled();
  });

  it.each([
    { hotProgressFilePath: "hot.mp4" },
    { subtitlePath: "caption.srt" },
    { assFilePath: "caption.srt" },
    { assFilePath: undefined },
  ])("保留原有输入和字幕处理 %j", async (overrides) => {
    const command = await genMergeAssMp4Command({ ...files, ...overrides }, config, options);
    const original = await genMergeAssMp4Command(
      { ...files, ...overrides },
      { ...config, cudaAssBlend: false },
      options,
    );
    expect(command._getArguments()).toEqual(original._getArguments());
    expect(utils.supportsCudaAss).not.toHaveBeenCalled();
  });

  it.each([{ pix_fmt: "yuv420p10le" }, { width: 1919 }, { height: 1079 }])(
    "不兼容的视频流使用 CPU 混合 %j",
    async (stream) => {
      const command = await genMergeAssMp4Command(files, config, {
        videoStream: { ...videoStream, ...stream },
      });
      expect(command._getArguments()).toContain("[0:v]subtitles=弹幕.ass[0:video]");
    },
  );

  it("普通版 FFmpeg 使用 CPU 混合，保留 NVENC 编码", async () => {
    vi.mocked(utils.supportsCudaAss).mockResolvedValue(false);
    const command = await genMergeAssMp4Command(files, config, options);
    const args = command._getArguments();
    expect(args).toContain("[0:v]subtitles=弹幕.ass[0:video]");
    expect(args).toContain("h264_nvenc");
    expect(args).not.toContain("-hwaccel");
  });
});
