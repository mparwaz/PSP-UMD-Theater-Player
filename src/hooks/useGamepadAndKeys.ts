import {useEffect, useRef, useState} from 'react';

export interface InputActionHandlers {
  onUp?: () => void;
  onDown?: () => void;
  onLeft?: () => void;
  onRight?: () => void;
  onConfirm?: () => void;
  onBack?: () => void;
  onTriangle?: () => void;
  onSquare?: () => void;
  onLeftTrigger?: () => void;
  onRightTrigger?: () => void;
  onPlayPause?: () => void;
  onFastForward?: () => void;
  onScreenMode?: () => void;
}

export function useGamepadAndKeys(
  handlers: InputActionHandlers,
  enabled = true,
): {connectedGamepadName: string | null} {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const [connectedGamepadName, setConnectedGamepadName] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      const h = handlersRef.current;
      switch (e.key) {
        case 'ArrowUp':
          e.preventDefault();
          h.onUp?.();
          break;
        case 'ArrowDown':
          e.preventDefault();
          h.onDown?.();
          break;
        case 'ArrowLeft':
          e.preventDefault();
          h.onLeft?.();
          break;
        case 'ArrowRight':
          e.preventDefault();
          h.onRight?.();
          break;
        case 'Enter':
          e.preventDefault();
          h.onConfirm?.();
          break;
        case ' ':
          e.preventDefault();
          if (h.onPlayPause) {
            h.onPlayPause();
          } else {
            h.onConfirm?.();
          }
          break;
        case 'Escape':
        case 'Backspace':
          e.preventDefault();
          h.onBack?.();
          break;
        case 't':
        case 'T':
          e.preventDefault();
          h.onTriangle?.();
          break;
        case 'i':
        case 'I':
        case 'd':
        case 'D':
          e.preventDefault();
          h.onSquare?.();
          break;
        case '[':
        case 'q':
        case 'Q':
          e.preventDefault();
          h.onLeftTrigger?.();
          break;
        case ']':
        case 'e':
        case 'E':
          e.preventDefault();
          h.onRightTrigger?.();
          break;
        case 'f':
        case 'F':
          e.preventDefault();
          h.onFastForward?.();
          break;
        case 'm':
        case 'M':
          e.preventDefault();
          h.onScreenMode?.();
          break;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled]);

  useEffect(() => {
    if (!enabled || typeof navigator === 'undefined' || !navigator.getGamepads) {
      return;
    }

    let rafId = 0;
    const prevButtons: Record<number, boolean> = {};
    let lastStickMove = 0;

    const updateGamepadStatus = () => {
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      const active = Array.from(pads).find((p) => p && p.connected);
      setConnectedGamepadName(active ? active.id : null);
    };

    const poll = () => {
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      const pad = Array.from(pads).find((p) => p && p.connected);

      if (pad) {
        const h = handlersRef.current;
        const pressed = (idx: number) => Boolean(pad.buttons[idx]?.pressed);
        const justPressed = (idx: number) => {
          const cur = pressed(idx);
          const prev = Boolean(prevButtons[idx]);
          prevButtons[idx] = cur;
          return cur && !prev;
        };

        // Standard Gamepad Mapping (Xbox / PlayStation DualSense / DualShock)
        if (justPressed(0)) h.onConfirm?.(); // A / Cross
        if (justPressed(1)) h.onBack?.(); // B / Circle
        if (justPressed(2)) h.onSquare?.(); // X / Square
        if (justPressed(3)) h.onTriangle?.(); // Y / Triangle
        if (justPressed(4)) h.onLeftTrigger?.(); // LB / L1
        if (justPressed(5)) h.onRightTrigger?.(); // RB / R1
        if (justPressed(9)) h.onPlayPause?.(); // Start
        if (justPressed(12)) h.onUp?.();
        if (justPressed(13)) h.onDown?.();
        if (justPressed(14)) h.onLeft?.();
        if (justPressed(15)) h.onRight?.();

        const now = performance.now();
        if (now - lastStickMove > 220) {
          const axX = pad.axes[0] ?? 0;
          const axY = pad.axes[1] ?? 0;
          if (axY < -0.55) {
            h.onUp?.();
            lastStickMove = now;
          } else if (axY > 0.55) {
            h.onDown?.();
            lastStickMove = now;
          } else if (axX < -0.55) {
            h.onLeft?.();
            lastStickMove = now;
          } else if (axX > 0.55) {
            h.onRight?.();
            lastStickMove = now;
          }
        }
      }

      rafId = requestAnimationFrame(poll);
    };

    window.addEventListener('gamepadconnected', updateGamepadStatus);
    window.addEventListener('gamepaddisconnected', updateGamepadStatus);
    updateGamepadStatus();
    rafId = requestAnimationFrame(poll);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('gamepadconnected', updateGamepadStatus);
      window.removeEventListener('gamepaddisconnected', updateGamepadStatus);
    };
  }, [enabled]);

  return {connectedGamepadName};
}
