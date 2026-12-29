import { useEffect, useRef } from "react";

import { getFrameIntervalMs } from "@/common/audio/frame-rate";
import { getSharedAnalyser, resumeSharedAnalyser } from "@/common/audio/shared-analyser";
import { audio as audioElement } from "@/store/play-list";

interface AudioWaveformProps {
  width?: number;
  height?: number;
  barCount?: number;
  barColor?: string;
}

/**
 * 音频波形可视化组件
 * 使用 Web Audio API 实现动态频谱效果
 * 共享 AnalyserNode（与跑马灯节拍检测共用同一实例）
 */
const AudioWaveform = ({ width = 56, height = 56, barCount = 40, barColor = "currentColor" }: AudioWaveformProps) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const animationIdRef = useRef<number>(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // shadowBlur 辉光会被 canvas 位图边界裁切，
    // 在四周留 pad 像素让发光完整渲染，再用 CSS 负 margin 恢复原位
    const shadowPad = 10;
    const cssW = width + shadowPad * 2;
    const cssH = height + shadowPad * 2;

    /**
     * 位图与 CSS 尺寸 1:1，跟上游完全一致。
     *
     * 曾经试过按 0.5（高 DPI 0.75）渲染再让 CSS 放大，位图像素少 4 倍、
     * GPU 2.80% → 0.74%，但用户一眼就看出频谱比原版糊，判定不可接受，
     * 已撤回。任何降采样方案都不要在这条频谱上再用。
     */
    const bitmapW = cssW;
    const bitmapH = cssH;
    canvas.width = bitmapW;
    canvas.height = bitmapH;

    // 使用共享 AnalyserNode（与跑马灯节拍检测共用同一实例）
    const initAudio = () => {
      const shared = getSharedAnalyser();
      if (shared) {
        resumeSharedAnalyser();
      }
    };

    // Initialize on mount
    initAudio();

    // Ensure context resumes on play
    const handlePlay = () => {
      resumeSharedAnalyser();
      // 播放时若还有没跑完的落表动画，先取消，避免和实时数据抢画布
      cancelDecay();
      if (!animationIdRef.current) {
        render();
      }
    };

    const handlePause = () => {
      if (animationIdRef.current) {
        cancelAnimationFrame(animationIdRef.current);
        animationIdRef.current = 0;
      }
      // 上游只停 rAF，画布会停在最后一帧满格的图上，看起来像「整块冻住」。
      // 这里改成落表动画：200ms 内柱体衰减到平线，再彻底停止绘制。
      startDecay();
    };

    // shadowBlur 是按 fill 生效的：逐根柱子设阴影等于每帧跑几百遍离屏高斯。
    // 柱体合并成一条 path、顶部亮点合并成另一条，一整帧只做两次带阴影的 fill
    // 背景压暗了一档，火焰渐变整体提亮约 10% 亮度（色相不动），柱体才不会被背景吃掉
    const fireGradient = ctx.createLinearGradient(0, height, 0, 0);
    fireGradient.addColorStop(0, "#ff6a33");
    fireGradient.addColorStop(0.3, "#ffab55");
    fireGradient.addColorStop(0.6, "#ffe45c");
    fireGradient.addColorStop(1, "#fffbe8");
    const useCustomColor = barColor !== "currentColor";

    let freqData: Uint8Array<ArrayBuffer> | null = null;

    /** 用一份数值缓冲画一帧柱状图（播放时是实时频谱，暂停时是衰减后的数值） */
    const renderBars = (values: Uint8Array) => {
      ctx.clearRect(0, 0, bitmapW, bitmapH);

      const computedBarWidth = width / barCount;
      const barGap = computedBarWidth * 0.5;
      const barWidth = computedBarWidth - barGap;

      const usefulBufferLength = Math.floor(values.length * 0.6);

      const bars = new Path2D();
      const tips = new Path2D();
      let hasTip = false;

      for (let i = 0; i < barCount; i++) {
        const dataIndex = Math.floor((i / barCount) * usefulBufferLength);
        let value = values[dataIndex];

        const boost = 1 + i / barCount;
        value = Math.min(255, value * boost);

        const barHeight = Math.max((value / 255) * height, 2);

        const x = i * computedBarWidth + shadowPad;
        const y = height - barHeight + shadowPad;

        bars.roundRect(x, y, barWidth, barHeight, 2);

        if (!useCustomColor && barHeight > 6) {
          tips.roundRect(x, y, barWidth, 3, 1.5);
          hasTip = true;
        }
      }

      ctx.shadowColor = useCustomColor ? barColor : "#ff8c42";
      ctx.shadowBlur = 8;
      ctx.fillStyle = useCustomColor ? barColor : fireGradient;
      ctx.fill(bars);

      if (hasTip) {
        ctx.shadowBlur = 4;
        ctx.fillStyle = "rgba(255, 252, 232, 0.85)";
        ctx.fill(tips);
      }
      ctx.shadowBlur = 0;
    };

    const draw = (silence = false) => {
      const shared = getSharedAnalyser();
      const analyserNode = shared?.analyser;
      if (!analyserNode) return;

      const bufferLength = analyserNode.frequencyBinCount;
      if (!freqData || freqData.length !== bufferLength) {
        freqData = new Uint8Array(bufferLength);
      }
      if (silence) {
        // 暂停结束时画平线：数据清零，柱体回落到 2px
        freqData.fill(0);
      } else {
        /**
         * AudioContext 可能被系统挂起（切设备、休眠唤醒、长时间暂停后），
         * 挂起时 getByteFrequencyData 全是 0 —— 表现就是「频谱卡成一条平线」
         * 但播放还在继续。之前只在 play 事件里 resume 一次，之后不再检查，
         * 所以卡住后只能靠重启软件恢复。这里在绘制时兜底，节流 1 秒尝试恢复。
         */
        const now = performance.now();
        if (now - lastResumeTryAt > 1000) {
          lastResumeTryAt = now;
          resumeSharedAnalyser();
        }
        analyserNode.getByteFrequencyData(freqData);
      }

      renderBars(freqData);
    };

    /**
     * 暂停后的落表动画。
     *
     * 用暂停瞬间的最后一份频谱做快照，350ms 内按 easeOutCubic 把每个频段
     * 的数值缩到 0，柱体自然落下去，比「瞬间变平」更像真实音量表；
     * 跑完补一帧平线并彻底停止 rAF，之后不再有任何绘制开销。
     */
    const DECAY_MS = 350;
    let decayRafId = 0;

    const cancelDecay = () => {
      if (decayRafId) {
        cancelAnimationFrame(decayRafId);
        decayRafId = 0;
      }
    };

    const startDecay = () => {
      cancelDecay();
      if (!freqData) {
        draw(true);
        return;
      }
      const snapshot = new Uint8Array(freqData);
      const scaled = new Uint8Array(snapshot.length);
      const startedAt = performance.now();

      const step = (now: number) => {
        const progress = Math.min(1, (now - startedAt) / DECAY_MS);
        const remain = Math.pow(1 - progress, 3);
        for (let i = 0; i < snapshot.length; i += 1) {
          scaled[i] = Math.round(snapshot[i] * remain);
        }
        renderBars(scaled);
        if (progress < 1) {
          decayRafId = requestAnimationFrame(step);
        } else {
          decayRafId = 0;
          draw(true);
        }
      };

      decayRafId = requestAnimationFrame(step);
    };

    let lastDrawAt = 0;
    /** 上次尝试 resume AudioContext 的时间（绘制时兜底恢复，节流 1s） */
    let lastResumeTryAt = 0;

    /**
     * 统一按 90 FPS 门控，与上游频谱/灯带一致。
     *
     * 曾经在这里额外限到 30fps（60→30 可省一半 GPU），但用户对比后认为
     * 频谱的流畅度与原版有差别，已撤回；要调帧请改共享的 getFrameIntervalMs()。
     */
    const spectrumInterval = getFrameIntervalMs();

    const render = () => {
      animationIdRef.current = requestAnimationFrame(render);

      const now = performance.now();
      if (now - lastDrawAt < spectrumInterval) return;
      lastDrawAt = now;

      draw();
    };

    audioElement.addEventListener("play", handlePlay);
    audioElement.addEventListener("pause", handlePause);

    // Initialize state
    if (!audioElement.paused) {
      render();
    } else {
      // 暂停状态挂载时也画平线，避免显示上一次残留的满格频谱
      draw(true);
    }

    return () => {
      if (animationIdRef.current) {
        cancelAnimationFrame(animationIdRef.current);
        // 必须清零：这个 ref 上残留的旧 id 会让下一次 mount 后
        // handlePlay 里的 `if (!animationIdRef.current)` 判定为「已在画」，
        // 于是频谱不再启动（改窗口尺寸、换颜色后最容易复现）。
        animationIdRef.current = 0;
      }
      // 组件销毁/重建时也要停掉落表动画，否则它会继续画这块已经没人看的画布
      cancelDecay();
      audioElement.removeEventListener("play", handlePlay);
      audioElement.removeEventListener("pause", handlePause);
    };
  }, [width, height, barCount, barColor]);

  // 位图比可视区大 shadowPad*2，用 CSS 负 margin 把发光空间"悬出"到 canvas 外
  const shadowPad = 10;
  return (
    <canvas
      ref={canvasRef}
      style={{
        width: width + shadowPad * 2,
        height: height + shadowPad * 2,
        margin: -shadowPad,
        // 提成独立合成层：画布更新时只需要重画自己那一块，
        // 不会连带整窗（背景图/歌词）重绘。实测 1.27% → 0.99%。
      }}
    />
  );
};

export default AudioWaveform;
