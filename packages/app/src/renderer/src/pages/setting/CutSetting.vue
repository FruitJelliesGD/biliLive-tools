<template>
  <n-form label-placement="left" :label-width="labelWidth">
    <n-form-item>
      <template #label>
        <Tip text="自动保存" tip="在进行操作之后，自动保存项目文件"></Tip>
      </template>
      <n-switch v-model:value="config.videoCut.autoSave" />
    </n-form-item>
    <n-form-item>
      <template #label>
        <Tip text="缓存波形图数据" tip="缓存波形图数据，避免每次重新计算波形图"></Tip>
      </template>
      <n-switch v-model:value="config.videoCut.cacheWaveform" />
    </n-form-item>
    <n-form-item>
      <template #label>
        <Tip
          text="EmojiDMRender 目录"
          tip="用于切片导出的彩色表情渲染，留空时会自动查找同级目录下的 EmojiDMRender"
        ></Tip>
      </template>
      <n-input
        v-model:value="config.emojiDMRenderPath"
        placeholder="留空自动查找 EmojiDMRender 目录"
        clearable
      />
    </n-form-item>
    <n-form-item>
      <template #label>
        <Tip
          text="EmojiDMRender Python"
          tip="EmojiDMRender 使用的 Python 可执行文件路径，留空时优先使用 EmojiDMRender/venv，其次使用系统 Python"
        ></Tip>
      </template>
      <n-input
        v-model:value="config.emojiDMRenderPythonPath"
        placeholder="留空自动使用 EmojiDMRender/venv 或系统 Python"
        clearable
      />
    </n-form-item>
  </n-form>
</template>

<script setup lang="ts">
import { useBreakpoints } from "@renderer/hooks";
import type { AppConfig } from "@biliLive-tools/types";

const config = defineModel<AppConfig>("data", {
  default: () => {},
});
const { isMobile } = useBreakpoints();
const labelWidth = computed(() => {
  return isMobile.value ? "90px" : "150px";
});
</script>

<style scoped lang="less">
.item {
  display: flex;
}
</style>
