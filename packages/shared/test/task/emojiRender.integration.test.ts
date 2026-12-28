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

  it("把 biliLive 弹幕预设的字号、粗体和布局映射到 EmojiDMRender", () => {
    const preset = {
      fontname: "Microsoft YaHei",
      fontsize: 40,
      bold: false,
      opacity100: 75,
      outline: 1,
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
    const script = [
      "import importlib.util, json, sys",
      "from types import SimpleNamespace",
      "renderer, adapter_path, payload = sys.argv[1:4]",
      "spec = importlib.util.spec_from_file_location('emoji_adapter', adapter_path)",
      "adapter = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(adapter)",
      "adapter.bootstrap_renderer(renderer)",
      "results = []",
      "for case in json.loads(payload):",
      "    args = adapter.load_render_args(renderer, {'render_args_overrides': {'rescale_to_1080p': case['rescale']}})",
      "    adapter.apply_bili_danmu_style(args, case['preset'], SimpleNamespace(resolution=case['resolution']))",
      "    d = args['danmaku']",
      "    results.append({k: d.get(k) for k in ['font', 'fontsize', 'bold', 'opacity', 'outline_size', 'vertical_ratio', 'margin_top', 'speed']})",
      "print(json.dumps(results))",
    ].join("\n");
    const cases = [
      { preset, resolution: [1280, 720], rescale: true },
      { preset, resolution: [1920, 1080], rescale: true },
      { preset, resolution: [1280, 720], rescale: false },
      {
        preset: {
          ...preset,
          fontname: "SimHei",
          bold: true,
          fontSizeResponsive: false,
          "top-margin": 10,
        },
        resolution: [1280, 720],
        rescale: true,
      },
    ];
    const output = execFileSync(
      pythonPath!,
      ["-c", script, rendererPath!, adapterPath, JSON.stringify(cases)],
      {
        encoding: "utf8",
        windowsHide: true,
      },
    );
    expect(JSON.parse(output)).toEqual([
      {
        font: "Microsoft YaHei",
        fontsize: 45,
        bold: false,
        opacity: 0.75,
        outline_size: "1.5px",
        vertical_ratio: 0.9,
        margin_top: "0px",
        speed: 160,
      },
      {
        font: "Microsoft YaHei",
        fontsize: 40,
        bold: false,
        opacity: 0.75,
        outline_size: "1px",
        vertical_ratio: 0.9,
        margin_top: "0px",
        speed: 160,
      },
      {
        font: "Microsoft YaHei",
        fontsize: 30,
        bold: false,
        opacity: 0.75,
        outline_size: "1px",
        vertical_ratio: 0.9,
        margin_top: "0px",
        speed: 106.66666666666667,
      },
      {
        font: "SimHei",
        fontsize: 60,
        bold: true,
        opacity: 0.75,
        outline_size: "1.5px",
        vertical_ratio: 0.9,
        margin_top: "15px",
        speed: 160,
      },
    ]);
  });

  it("把 NTSC 帧率的时间基约分为 PyAV 可接受的有理数", () => {
    const script = [
      "import importlib.util, json, sys",
      "renderer, adapter_path = sys.argv[1:3]",
      "spec = importlib.util.spec_from_file_location('emoji_adapter', adapter_path)",
      "adapter = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(adapter)",
      "adapter.bootstrap_renderer(renderer)",
      "adapter.patch_gpu_time_base()",
      "from DMR.Render.engines import gpu_render, av_timeline",
      "rates = [59.94005994005994, 29.97002997, 23.976023976]",
      "result = {}",
      "for rate in rates:",
      "    for label, module in (('gpu', gpu_render), ('av', av_timeline)):",
      "        base = module.Fraction(1, 1) / module.Fraction(str(rate))",
      "        result[f'{label}:{rate}'] = [base.numerator, base.denominator]",
      "audio = av_timeline.Fraction(1, 48000)",
      "result['audio'] = [audio.numerator, audio.denominator]",
      "print(json.dumps(result))",
    ].join("\n");
    const output = execFileSync(pythonPath!, ["-c", script, rendererPath!, adapterPath], {
      encoding: "utf8",
      windowsHide: true,
    });
    expect(JSON.parse(output)).toEqual({
      "gpu:59.94005994005994": [1001, 60000],
      "av:59.94005994005994": [1001, 60000],
      "gpu:29.97002997": [1001, 30000],
      "av:29.97002997": [1001, 30000],
      "gpu:23.976023976": [1001, 24000],
      "av:23.976023976": [1001, 24000],
      audio: [1, 48000],
    });
  });
});
