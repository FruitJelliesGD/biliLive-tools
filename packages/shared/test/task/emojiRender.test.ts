import { afterEach, describe, expect, it } from "vitest";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { parseSync } from "subtitle";
import {
  buildEmojiRenderArgsOverrides,
  buildEmojiRenderEventsFromAss,
  buildEmojiRenderEventsFromXml,
  resolveEmojiRenderEnvironment,
  retimeSrtToClip,
  serializeEmojiRenderEvents,
} from "../../src/task/emojiRender.js";

const tempDirs: string[] = [];
const tempDir = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "blt-emoji-render-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

const DOG_URL = "https://i0.hdslb.com/bfs/emote/dog.png";
const WHOLE_URL = "https://i0.hdslb.com/bfs/emote/whole.png";

function sampleXml(): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<i>",
    `<d p="5.5,1,25,16777215,0,0,0,0" user="alice" uid="1" img="${WHOLE_URL}">[大表情]</d>`,
    '<d p="7.2,1,25,16777215,0,0,0,0" user="bob" uid="2" emoticons="{&quot;[dog]&quot;:&quot;' +
      DOG_URL +
      '&quot;}">看看 [dog] 😀</d>',
    '<d p="2.0,1,25,16711680,0,0,0,0" user="carol" uid="3">切片前</d>',
    '<d p="40.0,1,25,16777215,0,0,0,0" user="late" uid="4">切片后</d>',
    '<sc ts="20.5" price="30" user="dave" uid="5" time="60">醒目</sc>',
    '<gift ts="21" price="1000" giftname="辣条" giftcount="2" user="eve" uid="6"/>',
    '<guard ts="22" price="20000" giftname="舰长" giftcount="1" user="frank" uid="7"/>',
    "</i>",
  ].join("\n");
}

describe("buildEmojiRenderEventsFromXml", () => {
  it("把 XML 弹幕转换为 EmojiDMRender JSONL 事件", async () => {
    const dir = await tempDir();
    const xmlPath = path.join(dir, "danmu.xml");
    await fs.writeFile(xmlPath, sampleXml(), "utf8");

    const data = await buildEmojiRenderEventsFromXml(xmlPath, 5, 25);

    expect(data.platform).toBe("bilibili");
    // 切片起点之前 30 秒内的弹幕仍会保留，让切片开始时已在屏幕上的弹幕继续滚动。
    expect(data.events.map((event) => event.received_at)).toEqual([-3, 0.5, 2.2, 15.5, 16, 17]);
    expect(data.events[0]).toMatchObject({ type: "danmaku", content: "切片前", color: "ff0000" });
    expect(data.events[1]).toMatchObject({
      type: "danmaku",
      received_at: 0.5,
      content: "[大表情]",
      uname: "alice",
      emoticon: { name: "大表情", url: WHOLE_URL },
    });
    expect(data.events[2]).toMatchObject({
      type: "danmaku",
      received_at: 2.2,
      content: "看看 [dog] 😀",
      color: "ffffff",
    });
    expect(data.events[2].emoticon).toBeUndefined();
    expect(data.inlineEmojis.get("dog")).toBe(DOG_URL);
    expect(data.events[3]).toMatchObject({
      type: "superchat",
      price_cny: 30,
      platform_duration: 60,
    });
    expect(data.events[4]).toMatchObject({
      type: "gift",
      gift_name: "辣条",
      gift_count: 2,
      unit_price_cny: 1,
      price_cny: 2,
    });
    expect(data.events[5]).toMatchObject({
      type: "member",
      member_price: 20,
      member_count: 1,
      price_cny: 20,
    });

    const lines = serializeEmojiRenderEvents(data)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines[0]).toEqual({
      type: "meta",
      schema: 1,
      segment_start_time: 0,
      platform: "bilibili",
    });
    expect(lines).toHaveLength(7);
    expect(lines[2].content).toBe("[大表情]");
  });

  it("兼容本工具 XML 与录播姬 XML 的价格单位和 raw 字段", async () => {
    const dir = await tempDir();
    const ownPath = path.join(dir, "own.xml");
    await fs.writeFile(
      ownPath,
      [
        "<i>",
        '<metadata platform="bilibili" user_name="tester"></metadata>',
        '<sc ts="1" price="30000" user="a" uid="1" time="60">三十元</sc>',
        '<gift ts="2" price="100" giftname="辣条" giftcount="10" user="a" uid="1"/>',
        '<guard ts="3" price="198000" giftname="舰长" giftcount="1" level="3" user="a" uid="1"/>',
        "</i>",
      ].join("\n"),
      "utf8",
    );
    const own = await buildEmojiRenderEventsFromXml(ownPath, 0, 10);
    expect(own.events[0]).toMatchObject({ type: "superchat", price_cny: 30 });
    expect(own.events[1]).toMatchObject({
      type: "gift",
      gift_count: 10,
      unit_price_cny: 0.1,
      price_cny: 1,
    });
    expect(own.events[2]).toMatchObject({
      type: "member",
      member_name: "舰长",
      member_price: 198,
      price_cny: 198,
    });

    const recorderPath = path.join(dir, "recorder.xml");
    await fs.writeFile(
      recorderPath,
      [
        "<i>",
        '<BililiveRecorderRecordInfo roomid="1" name="room"/>',
        '<sc ts="1" price="30" user="a" uid="1" time="60">三十元</sc>',
        '<gift ts="2" raw="{&quot;coin_type&quot;:&quot;gold&quot;,&quot;total_coin&quot;:1000,&quot;num&quot;:10}" giftname="辣条" giftcount="10" user="a" uid="1"/>',
        '<guard ts="3" level="3" count="1" raw="{&quot;price&quot;:198000,&quot;num&quot;:1}" user="a" uid="1"/>',
        "</i>",
      ].join("\n"),
      "utf8",
    );
    const recorder = await buildEmojiRenderEventsFromXml(recorderPath, 0, 10);
    expect(recorder.events[0]).toMatchObject({ type: "superchat", price_cny: 30 });
    expect(recorder.events[1]).toMatchObject({
      type: "gift",
      price_cny: 1,
      unit_price_cny: 0.1,
    });
    expect(recorder.events[2]).toMatchObject({
      type: "member",
      member_name: "舰长",
      member_count: 1,
      member_price: 198,
      price_cny: 198,
    });
  });
});

describe("buildEmojiRenderEventsFromAss", () => {
  it("在没有 XML 时从 ASS 对话提取文字弹幕", async () => {
    const dir = await tempDir();
    const assPath = path.join(dir, "danmu.ass");
    const ass = [
      "[Script Info]",
      "ScriptType: v4.00+",
      "[V4+ Styles]",
      "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
      "Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Dialogue: 0,0:00:06.00,0:00:08.00,Default,,0,0,0,,{\\an8}你好 😀",
      "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,切片前",
    ].join("\n");
    await fs.writeFile(assPath, ass, "utf8");

    const data = await buildEmojiRenderEventsFromAss(assPath, 5, 25);

    expect(data.events).toHaveLength(1);
    expect(data.events[0]).toMatchObject({ type: "danmaku", received_at: 1, content: "你好 😀" });
    expect(data.platform).toBe("bilibili");
  });
});

describe("retimeSrtToClip", () => {
  it("裁剪并平移到切片起点", () => {
    const srt = [
      "1",
      "00:00:05,000 --> 00:00:07,000",
      "切片内",
      "",
      "2",
      "00:00:01,000 --> 00:00:02,000",
      "切片前",
      "",
    ].join("\n");

    const cues = parseSync(retimeSrtToClip(srt, 5)).filter((node) => node.type === "cue");
    expect(cues).toHaveLength(1);
    expect(cues[0].data).toMatchObject({ start: 0, end: 2000, text: "切片内" });
  });
});

describe("buildEmojiRenderArgsOverrides", () => {
  it("把 FFmpeg 预设映射为 EmojiDMRender render_args", () => {
    expect(
      buildEmojiRenderArgsOverrides({
        encoder: "h264_nvenc",
        bitrateControl: "ABR",
        bitrate: 8000,
        audioCodec: "copy",
        fps: 60,
        resetResolution: true,
        resolutionWidth: 1920,
        resolutionHeight: 1080,
      }),
    ).toMatchObject({
      video_codec: "h264",
      use_gpu_encode: true,
      audio_mode: "copy",
      video_bitrate: "8000K",
      fps: 60,
      rescale_to_1080p: true,
    });
    expect(
      buildEmojiRenderArgsOverrides({
        encoder: "libx265",
        bitrateControl: "CRF",
        audioCodec: "aac",
      }),
    ).toMatchObject({
      video_codec: "h265",
      use_gpu_encode: false,
      audio_mode: "aac",
    });
    expect(
      buildEmojiRenderArgsOverrides({
        encoder: "libx264",
        resetResolution: true,
        resolutionWidth: 1280,
        resolutionHeight: 720,
      }).rescale_to_1080p,
    ).toBe(false);
    expect(buildEmojiRenderArgsOverrides({ encoder: "libx264" }).rescale_to_1080p).toBeUndefined();
  });
});

describe("resolveEmojiRenderEnvironment", () => {
  it("使用配置的目录、Python 和适配脚本", async () => {
    const dir = await tempDir();
    const rendererDir = path.join(dir, "EmojiDMRender");
    const scriptPath = path.join(dir, "adapter.py");
    await fs.outputFile(path.join(rendererDir, "DMR", "Render", "engines", "cpu_render.py"), "");
    await fs.outputFile(
      path.join(rendererDir, "DMR", "Config", "default.yml"),
      "render_args: {}\n",
    );
    await fs.writeFile(scriptPath, "");

    const environment = resolveEmojiRenderEnvironment({
      rendererPath: rendererDir,
      pythonPath: process.execPath,
      scriptPath,
      ffmpegPath: "ffmpeg",
      ffprobePath: "ffprobe",
    });

    expect(environment).toEqual({
      rendererDir: path.resolve(rendererDir),
      pythonPath: process.execPath,
      scriptPath: path.resolve(scriptPath),
      ffmpegPath: "ffmpeg",
      ffprobePath: "ffprobe",
    });
  });
});
