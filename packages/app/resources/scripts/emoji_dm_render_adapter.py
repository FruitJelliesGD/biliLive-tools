#!/usr/bin/env python3
"""Adapter for reusing EmojiDMRender's CPU/GPU rendering engines in biliLive-tools slices."""

from __future__ import annotations

import argparse
import importlib
import json
import math
import os
import sys
import types


def deep_merge(base, override):
    result = dict(base or {})
    for key, value in (override or {}).items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = deep_merge(result[key], value)
        else:
            result[key] = value
    return result


def bootstrap_renderer(renderer_dir):
    renderer_dir = os.path.abspath(renderer_dir)
    if renderer_dir not in sys.path:
        sys.path.insert(0, renderer_dir)
    # Avoid executing the full DMR/__init__.py (recorders, WebUI, uploaders, etc.).
    if "DMR" not in sys.modules:
        package = types.ModuleType("DMR")
        package.__path__ = [os.path.join(renderer_dir, "DMR")]
        package.__package__ = "DMR"
        package.__file__ = os.path.join(renderer_dir, "DMR", "__init__.py")
        sys.modules["DMR"] = package
    return renderer_dir


def load_render_args(renderer_dir, config):
    import yaml

    default_path = os.path.join(renderer_dir, "DMR", "Config", "default.yml")
    with open(default_path, "r", encoding="utf-8") as stream:
        default_config = yaml.safe_load(stream) or {}
    render_args = dict(default_config.get("render_args") or {})
    global_path = config.get("global_config") or os.path.join(renderer_dir, "configs", "global.yml")
    if global_path and os.path.isfile(global_path):
        with open(global_path, "r", encoding="utf-8") as stream:
            user_global = yaml.safe_load(stream) or {}
        user_render_args = user_global.get("render_args") or {}
        if isinstance(user_render_args, dict):
            render_args = deep_merge(render_args, user_render_args)
    overrides = config.get("render_args_overrides") or {}
    if isinstance(overrides, dict):
        render_args = deep_merge(render_args, overrides)
    return render_args


def _float_or_none(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _responsive_font_size(height_map, height):
    """Match biliLive-tools getFontSize() interpolation/extrapolation."""
    if not isinstance(height_map, (list, tuple)) or not height_map:
        raise ValueError("fontSizeResponsiveParams is empty")
    pairs = []
    for item in height_map:
        if isinstance(item, (list, tuple)) and len(item) >= 2:
            pairs.append((float(item[0]), float(item[1])))
    if not pairs:
        raise ValueError("fontSizeResponsiveParams is empty")
    pairs.sort(key=lambda item: item[0])
    slope = 0.03
    if height <= pairs[0][0]:
        return math.ceil(pairs[0][1] + (height - pairs[0][0]) * slope)
    for (h1, s1), (h2, s2) in zip(pairs, pairs[1:]):
        if h1 <= height <= h2:
            if h2 == h1:
                return math.ceil(s2)
            return math.ceil(s1 + (s2 - s1) * ((height - h1) / (h2 - h1)))
    return math.ceil(pairs[-1][1] + (height - pairs[-1][0]) * slope)


def apply_bili_danmu_style(render_args, preset, video):
    """Apply the biliLive-tools danmaku preset to EmojiDMRender render_args."""
    if not isinstance(preset, dict) or not preset:
        return render_args
    from DMR.Render.core.resolution import resolve_render_canvas

    danmaku = render_args.get("danmaku")
    if not isinstance(danmaku, dict):
        danmaku = {}

    fontname = str(preset.get("fontname") or "").strip()
    if fontname:
        danmaku["font"] = fontname

    base_height = 1080.0
    resolution = preset.get("resolution")
    if isinstance(resolution, (list, tuple)) and len(resolution) >= 2:
        base_height = _float_or_none(resolution[1]) or base_height
    video_resolution = getattr(video, "resolution", None)
    if preset.get("resolutionResponsive") and video_resolution and len(video_resolution) >= 2:
        width = _float_or_none(video_resolution[0])
        height = _float_or_none(video_resolution[1])
        if width and height:
            base_height = height

    fontsize = _float_or_none(preset.get("fontsize"))
    if preset.get("fontSizeResponsive"):
        try:
            fontsize = float(
                _responsive_font_size(preset.get("fontSizeResponsiveParams"), base_height)
            )
        except (TypeError, ValueError):
            pass
    if not fontsize or fontsize <= 0:
        fontsize = 40.0

    canvas_width, canvas_height = resolve_render_canvas(
        video_resolution,
        rescale_to_1080p=bool(render_args.get("rescale_to_1080p", False)),
        rescale_orientation=render_args.get("rescale_orientation", "auto"),
    )
    scale = canvas_height / base_height if base_height > 0 else 1.0
    danmaku["fontsize"] = max(1, int(round(fontsize * scale)))

    if "bold" in preset:
        danmaku["bold"] = bool(preset.get("bold"))
    opacity = _float_or_none(preset.get("opacity100"))
    if opacity is not None:
        danmaku["opacity"] = max(0.0, min(1.0, opacity / 100.0))
    outline = _float_or_none(preset.get("outline"))
    if outline is not None:
        danmaku["outline_size"] = f"{max(0.0, outline * scale):g}px"

    display_area = _float_or_none(preset.get("displayarea"))
    scroll_area = _float_or_none(preset.get("scrollarea"))
    area = 1.0
    if display_area is not None and 0 < display_area < 1:
        area = display_area
    if scroll_area is not None and abs(scroll_area - 1.0) > 1e-6:
        area = min(area, scroll_area)
    danmaku["vertical_ratio"] = max(0.01, min(1.0, area))

    top_margin = _float_or_none(preset.get("top-margin"))
    if top_margin is not None:
        danmaku["margin_top"] = f"{max(0.0, top_margin * scale):g}px"
    scrolltime = _float_or_none(preset.get("scrolltime"))
    if scrolltime is not None and scrolltime > 0:
        danmaku["speed"] = max(1.0, float(canvas_width) / scrolltime)

    render_args["danmaku"] = danmaku
    return render_args


def gpu_render_available():
    """Return whether EmojiDMRender's CUDA renderer can be imported and used."""
    try:
        import warnings
        from DMR.Render.engines.gpu_render import load_cuda_modules

        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            cupy, _codec = load_cuda_modules()
        if int(cupy.cuda.runtime.getDeviceCount()) <= 0:
            return False
        cupy.cuda.Device(0).use()
        cupy.zeros(1)
        return True
    except Exception:
        return False


def resolve_engine(requested, render_args):
    """Pick the fastest engine while honoring the selected encoder."""
    requested = str(requested or "auto").strip().lower()
    if requested not in ("auto", "cpu_render", "gpu_render"):
        requested = "auto"
    if requested == "cpu_render":
        return "cpu_render"
    # gpu_render always encodes with NVENC. Auto only selects it when the
    # biliLive-tools video preset asked for an NVENC encoder.
    wants_nvenc = bool(render_args.get("use_gpu_encode", False))
    if requested == "gpu_render" or wants_nvenc:
        if gpu_render_available():
            return "gpu_render"
        if requested == "gpu_render":
            print("GPU_UNAVAILABLE:fallback to cpu_render", file=sys.stderr, flush=True)
    return "cpu_render"


def patch_gpu_time_base():
    """Keep NTSC rates (59.94/29.97/23.976) representable by PyAV's rationals.

    EmojiDMRender builds ``time_base`` from ``Fraction(str(frame_rate))``; for
    NTSC rates the resulting denominator exceeds the C long range on Windows,
    so the final MP4 mux fails with ``Python int too large to convert to C
    long``. Limiting the rate fraction to a sensible denominator preserves the
    60000/1001-style rate and keeps the exact frame duration.
    """
    from fractions import Fraction as OriginalFraction

    def safe_fraction(value=0, denominator=None):
        if denominator is not None:
            if isinstance(denominator, int):
                return OriginalFraction(value, denominator)
            return OriginalFraction(value) / OriginalFraction(str(denominator))
        if isinstance(value, (str, float)):
            result = OriginalFraction(value)
            if result.denominator > 100000:
                return result.limit_denominator(100000)
            return result
        return OriginalFraction(value)

    for module_name in (
        "DMR.Render.engines.gpu_render",
        "DMR.Render.engines.av_timeline",
    ):
        try:
            importlib.import_module(module_name).Fraction = safe_fraction
        except Exception:
            pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("config", help="JSON config generated by biliLive-tools")
    parser.add_argument("--check", action="store_true", help="Only verify renderer imports")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as stream:
        config = json.load(stream)

    renderer_dir = bootstrap_renderer(config["renderer_dir"])
    import yaml  # noqa: F401
    from DMR.utils.toolsmgr import ToolsList

    if config.get("ffmpeg_path"):
        ToolsList.set("ffmpeg", config["ffmpeg_path"])
    if config.get("ffprobe_path"):
        ToolsList.set("ffprobe", config["ffprobe_path"])

    from DMR.utils.ffprobe import FFprobe
    from DMR.utils import VideoInfo
    from DMR.Render.engines.cpu_render import CpuRender
    from DMR.Render.layout import LayoutCompiler

    if args.check:
        print("RENDERER_READY", flush=True)
        return 0

    render_args = load_render_args(renderer_dir, config)
    requested_engine = str(config.get("engine") or "auto").strip().lower()
    engine_name = resolve_engine(requested_engine, render_args)
    render_args["engine"] = engine_name

    video_path = os.path.abspath(config["video"])
    events_path = os.path.abspath(config["events"])
    output = os.path.abspath(config["output"])
    os.makedirs(os.path.dirname(output), exist_ok=True)

    resolution = FFprobe.get_resolution(video_path)
    duration = FFprobe.get_timeline_duration(video_path)
    video = VideoInfo(
        path=video_path,
        dm_file_id=events_path,
        duration=duration,
        resolution=resolution,
    )

    apply_bili_danmu_style(render_args, config.get("danmu_preset"), video)

    layout_keys = {
        "include_events",
        "danmaku",
        "gift",
        "superchat",
        "member",
        "r2l",
        "slide_left",
        "slide_right",
        "cards",
    }
    def on_progress(pct, *_):
        print("PROGRESS:" + str(float(pct)), flush=True)

    def render_once(selected_engine):
        if selected_engine == "gpu_render":
            patch_gpu_time_base()
        compiler = LayoutCompiler(
            render_args, engine=selected_engine, engine_config=render_args
        )
        result = compiler.compile(
            video=video,
            events_path=events_path,
            previous_state=None,
            work_dir=os.path.dirname(output) or None,
        )
        try:
            target_args = {
                key: value
                for key, value in render_args.items()
                if key != "engine" and key not in layout_keys
            }
            if selected_engine == "gpu_render":
                from DMR.Render.engines.gpu_render import GpuRender

                target_render = GpuRender(**target_args)
            else:
                target_render = CpuRender(**target_args)
            return target_render.render_one(
                video=video,
                output=output,
                progress_cb=on_progress,
                render_plan=result.render_plan_path,
                canvas_resolution=result.next_state.canvas_resolution,
            )
        finally:
            result.cleanup()

    print("ENGINE:" + engine_name, flush=True)
    try:
        status, info = render_once(engine_name)
    except Exception as error:
        status, info = False, error
        print("RENDER_WARNING:" + str(error), file=sys.stderr, flush=True)

    if not status and engine_name == "gpu_render":
        print("FALLBACK:gpu_render->cpu_render:" + str(info), file=sys.stderr, flush=True)
        try:
            if os.path.exists(output):
                os.remove(output)
        except OSError:
            pass
        render_args["use_gpu_encode"] = False
        render_args["engine"] = "cpu_render"
        engine_name = "cpu_render"
        print("ENGINE:cpu_render", flush=True)
        try:
            status, info = render_once("cpu_render")
        except Exception as error:
            status, info = False, error
            print("RENDER_ERROR:" + str(error), file=sys.stderr, flush=True)

    if not status:
        print("RENDER_FAILED:" + str(info), file=sys.stderr, flush=True)
        return 1

    rendered_path = getattr(info, "path", None) or output
    if os.path.abspath(rendered_path) != output and os.path.isfile(rendered_path):
        os.replace(rendered_path, output)
    print("DONE:" + output, flush=True)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print("RENDER_ERROR:" + str(error), file=sys.stderr, flush=True)
        import traceback

        traceback.print_exc()
        sys.exit(1)
