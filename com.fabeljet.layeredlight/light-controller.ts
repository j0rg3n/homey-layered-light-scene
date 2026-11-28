'use strict';

import {
  Scene, Animation, Setting, SegmentInfo,
} from './scene-manager';
import { LightDevice, DeviceProvider } from './interfaces';

function log(message : string, ...optionalParams : unknown[]) {
  console.log(message, ...optionalParams);
}

function wait(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => resolve(), ms);
  });
}

// A fade with less than this left is not worth sending; land on the target instead.
const MIN_FADE_MS = 100;
// Two positions closer than one 8-bit step on every axis are the same position.
const POSITION_EPSILON = 1 / 255;

/** True when two settings are the same position (hue compared around the circle). */
export function settingsClose(a: Setting | undefined, b: Setting | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
  if (a.length !== b.length) return false;
  return a.every((v, i) => {
    let d = Math.abs(v - b[i]);
    if (i === 0 && a.length === 3) d = Math.min(d, 1 - d);
    return d <= POSITION_EPSILON;
  });
}

export class LightController {

  private deviceProvider: DeviceProvider;
  private activeAnimations: Map<string, { cancel: () => void }> = new Map();
  private knownValues: Map<string, Setting> = new Map();
  // Devices with a failed command since their last recorded value; their record is dropped so the
  // next evaluation sends the value again instead of trusting it.
  private failedDevices: Set<string> = new Set();

  // Listing devices costs a full Homey getDevices() round-trip. Cached, with a name index, so
  // a burst of ticks does not re-fetch and does not rescan the device list per light.
  private cachedDevices: LightDevice[] | null = null;
  private deviceIndex: Map<string, LightDevice> = new Map();

  constructor(deps: { deviceProvider: DeviceProvider }) {
    this.deviceProvider = deps.deviceProvider;
  }

  invalidateDevices() {
    this.cachedDevices = null;
    this.deviceIndex.clear();
  }

  private async getCachedDevices(): Promise<LightDevice[]> {
    if (this.cachedDevices === null) {
      this.cachedDevices = await this.deviceProvider.getDevices();
      this.deviceIndex = new Map(this.cachedDevices.map((device) => [device.name, device]));
    }
    return this.cachedDevices;
  }

  /**
   * Resolves the devices named by a scene. A name the cache has never seen means the cache is
   * stale (device added or renamed), so it refetches once; known names stay free.
   */
  private async resolveDevices(names: string[]): Promise<LightDevice[]> {
    await this.getCachedDevices();

    if (names.some((name) => !this.deviceIndex.has(name))) {
      this.invalidateDevices();
      await this.getCachedDevices();
    }

    const resolved: LightDevice[] = [];
    for (const name of names) {
      const device = this.deviceIndex.get(name);
      if (device) resolved.push(device);
    }
    return resolved;
  }

  async setCapabilityFloat(device: LightDevice, capabilityName: string, value: number, duration?: number) {
    const capability = device.capabilitiesObj[capabilityName];
    if (!capability) {
      log(`Warning: capability ${capabilityName} not found on ${device.name}`);
      return;
    }

    const scaledValue = value * (capability.max - capability.min) + capability.min;
    const description = `${device.name} ${capabilityName} to ${value} (=${scaledValue}${capability.units ?? ''}; range [${capability.min}, ${capability.max}])`;

    try {
      await device.setCapabilityValue({ capabilityId: capabilityName, value: scaledValue, opts: duration ? { duration } : undefined });
      log(`OK: ${description}${duration ? ` over ${duration}ms` : ''}`);
    } catch (error) {
      this.failedDevices.add(device.name);
      log(`Error: ${description}: ${error}`);
    }
  }

  async setOnOff(device: LightDevice, on: boolean, duration?: number) {
    try {
      await device.setCapabilityValue({ capabilityId: 'onoff', value: on, opts: duration ? { duration } : undefined });
      log(`OK: ${device.name} ${on ? 'on' : 'off'}${duration ? ` over ${duration}ms` : ''}`);
    } catch (error) {
      this.failedDevices.add(device.name);
      log(`Error: ${device.name} ${on ? 'on' : 'off'}: ${error}`);
    }
  }

  private recordKnown(name: string, value: Setting) {
    if (this.failedDevices.delete(name)) {
      this.knownValues.delete(name);
    } else {
      this.knownValues.set(name, value);
    }
  }

  /** assumeOn: the light is already known to be on, so a timed fade need not send onoff=true first. */
  async applySimpleSetting(device: LightDevice, setting: number[]|boolean|null, duration?: number, assumeOn = false) {
    log(`Applying ${setting} to ${device.name}${duration ? ` over ${duration}ms` : ''}...`);

    if (setting === null) {
      await this.setOnOff(device, false, duration);
      this.recordKnown(device.name, setting);
    } else if (setting === true || setting === false) {
      await this.setOnOff(device, setting, duration);
      this.recordKnown(device.name, setting);
    } else if (setting.length === 3) {
      const [h, s, l] = setting;
      if (duration && l > 0.01 && !assumeOn) await this.setOnOff(device, true); // must be on before fading to bright
      if (!duration && l > 0.01) {
        // Color before brightness: Homey serializes capabilities to the device, so the order
        // they're sent determines the order they take effect. Setting hue/sat first ensures
        // the light comes on in the correct color rather than flashing the previous color.
        await Promise.all([
          this.setCapabilityFloat(device, 'light_hue', h),
          this.setCapabilityFloat(device, 'light_saturation', s),
        ]);
        await Promise.all([
          this.setCapabilityFloat(device, 'dim', l),
          this.setOnOff(device, true),
        ]);
      } else {
        const ops: Promise<void>[] = [
          this.setCapabilityFloat(device, 'dim', l, duration),
          this.setCapabilityFloat(device, 'light_hue', h, duration),
          this.setCapabilityFloat(device, 'light_saturation', s, duration),
        ];
        if (!duration) ops.push(this.setOnOff(device, false));
        await Promise.all(ops);
      }
      this.recordKnown(device.name, setting);
    } else if (setting.length === 2) {
      const [l, t] = setting;
      if (duration && l > 0.01 && !assumeOn) await this.setOnOff(device, true);
      const known = this.knownValues.get(device.name);
      // An axis that is already at its target is not sent: on some bulbs any temperature command
      // arriving during a brightness fade cancels the fade.
      const temperatureUnchanged = Array.isArray(known) && known.length === 2
        && Math.abs(known[1] - t) <= POSITION_EPSILON;
      const ops: Promise<void>[] = [this.setCapabilityFloat(device, 'dim', l, duration)];
      if (!temperatureUnchanged) ops.push(this.setCapabilityFloat(device, 'light_temperature', t, duration));
      if (!duration) ops.push(this.setOnOff(device, l > 0.01));
      await Promise.all(ops);
      this.recordKnown(device.name, setting);
    } else if (setting.length === 1) {
      const [l] = setting;
      if (duration && l > 0.01 && !assumeOn) await this.setOnOff(device, true);
      const ops: Promise<void>[] = [this.setCapabilityFloat(device, 'dim', l, duration)];
      if (!duration) ops.push(this.setOnOff(device, l > 0.01));
      await Promise.all(ops);
      this.recordKnown(device.name, setting);
    }
  }

  async applyAnimation(device: LightDevice, animation: Animation): Promise<{ cancel: () => void }> {
    const animationId = `${device.id}-${Date.now()}`;
    let cancelled = false;

    const cancel = () => {
      cancelled = true;
      this.activeAnimations.delete(animationId);
    };

    this.activeAnimations.set(animationId, { cancel });

    const runAnimation = async () => {
      let prevValue: number[] | boolean | null = animation.keyframes[0]?.value ?? null;
      do {
        for (const keyframe of animation.keyframes) {
          if (cancelled) return;

          if (keyframe.transitionMs && !keyframe.hard) {
            await this.applyTransition(device, prevValue, keyframe.value, keyframe.transitionMs);
          } else {
            await this.applySimpleSetting(device, keyframe.value);
          }

          prevValue = keyframe.value;

          if (keyframe.holdMs && !cancelled) {
            await wait(keyframe.holdMs);
          }
        }
      } while (animation.loop && !cancelled);

      this.activeAnimations.delete(animationId);
    };

    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    runAnimation();

    return { cancel };
  }

  async applyTransition(
    device: LightDevice,
    fromValue: number[] | boolean | null,
    targetValue: number[] | boolean | null,
    durationMs: number,
  ) {
    const steps = Math.max(1, Math.ceil(durationMs / 100));
    const stepDuration = Math.floor(durationMs / steps);

    if (typeof targetValue === 'boolean' || targetValue === null
        || typeof fromValue === 'boolean' || fromValue === null) {
      await this.applySimpleSetting(device, targetValue);
      return;
    }

    const from = fromValue as number[];
    const to = targetValue as number[];
    const len = Math.max(from.length, to.length);

    for (let i = 1; i <= steps; i++) {
      const progress = i / steps;
      const stepped: number[] = [];
      for (let ch = 0; ch < len; ch++) {
        const a = from[ch] ?? 0;
        const b = to[ch] ?? 0;
        stepped.push(a + (b - a) * progress);
      }
      await this.applySimpleSetting(device, stepped);
      if (i < steps) await wait(stepDuration);
    }
  }

  async applySetting(device: LightDevice, setting: number[]|boolean|null|Animation) {
    if (setting !== null && typeof setting === 'object' && 'keyframes' in setting) {
      await this.applyAnimation(device, setting as Animation);
    } else {
      await this.applySimpleSetting(device, setting as number[]|boolean|null);
    }
  }

  async applyScene(scene: Scene) {
    const lights = await this.resolveDevices(Object.keys(scene));
    const jobs = [];

    for (const device of lights) {
      const setting = scene[device.name];
      if (setting === undefined) {
        continue;
      }

      jobs.push(this.applySetting(device, setting));
    }

    await Promise.all(jobs);
    log('Done!');
  }

  async applySceneInfo(infoMap: Map<string, SegmentInfo>, changes: Scene) {
    const anchorMs = Date.now();
    const lights = await this.resolveDevices(Object.keys(changes));
    const jobs: Promise<void>[] = [];

    for (const device of lights) {
      const info = infoMap.get(device.name);
      if (!info) continue;

      if (info.transition !== null) {
        const remainingMs = info.transition.totalMs - info.transition.elapsedMs;
        jobs.push(this.emitInterpolation(device, info.value, info.transition.sTo, remainingMs, anchorMs));
      } else if (!settingsClose(this.knownValues.get(device.name), info.value)) {
        // A hold or step segment: nothing to send if the light already holds (or is fading to) it.
        jobs.push(this.applySimpleSetting(device, info.value));
      }
    }

    await Promise.all(jobs);
    log('Done!');
  }

  cancelAllAnimations() {
    for (const [, animation] of this.activeAnimations) {
      animation.cancel();
    }
    this.activeAnimations.clear();
  }

  private getLightness(setting: number[]): number {
    return setting.length === 3 ? setting[2] : setting[0];
  }

  /**
   * anchorMs is when this evaluation started (default: now). The fade is given the time left in the
   * segment when it is sent, so time spent on earlier commands is not added to the end of the fade.
   */
  async emitInterpolation(
    device: LightDevice,
    currentValue: Setting,
    targetValue: Setting,
    durationMs: number,
    anchorMs: number = Date.now(),
  ) {
    const known = this.knownValues.get(device.name);
    const knownVisible = Array.isArray(known) && this.getLightness(known) > 0.01;
    // Already at the start position and on: nothing to snap to.
    const alreadyThere = knownVisible && settingsClose(known, currentValue);
    let assumeOn = alreadyThere;

    if (!alreadyThere) {
      // If the previous hw fade targeted dim≈0, the device may be at its hardware minimum
      // brightness (not truly off). Send onoff=false first so we start from a clean off state.
      if (Array.isArray(known) && this.getLightness(known) <= 0.01) {
        await this.setOnOff(device, false);
      }
      // Snap to current interpolated position immediately (no duration)
      await this.applySimpleSetting(device, currentValue);
      assumeOn = Array.isArray(currentValue) && this.getLightness(currentValue) > 0.01;
    }

    if (durationMs > 0) {
      const remainingMs = durationMs - (Date.now() - anchorMs);
      if (remainingMs >= MIN_FADE_MS) {
        // Delegate the remaining fade to Homey hardware, prioritizing the dominant dimension
        await this.applyPrioritizedFade(device, currentValue, targetValue, remainingMs, assumeOn);
      } else {
        await this.applySimpleSetting(device, targetValue);
      }
    }
  }

  // [dim, temperature]: one axis carries the fade, the other is set first without a duration, and the
  // fade is the last command sent. On older Zigbee bulbs a temperature command during a brightness
  // fade cancels it, and two timed commands at once collapse the brightness fade to a jump.
  private async fadeDimTemperature(
    device: LightDevice,
    from: number[],
    to: number[],
    durationMs: number,
    assumeOn: boolean,
  ) {
    const [fL, fT] = from;
    const [tL, tT] = to;
    const known = this.knownValues.get(device.name);
    const knownT = Array.isArray(known) && known.length === 2 ? known[1] : fT;

    if (Math.abs(tL - fL) * 3 >= Math.abs(tT - fT)) {
      // Brightness dominates: settle the temperature, then fade brightness.
      if (Math.abs(knownT - tT) > POSITION_EPSILON) await this.setCapabilityFloat(device, 'light_temperature', tT);
      if (tL > 0.01 && !assumeOn) await this.setOnOff(device, true);
      await this.setCapabilityFloat(device, 'dim', tL, durationMs);
    } else {
      // Temperature dominates: settle the brightness, then fade temperature.
      if (tL > 0.01 && !assumeOn) await this.setOnOff(device, true);
      await this.setCapabilityFloat(device, 'dim', tL);
      if (tL <= 0.01) await this.setOnOff(device, false);
      await this.setCapabilityFloat(device, 'light_temperature', tT, durationMs);
    }
    this.recordKnown(device.name, to);
  }

  // Fades only the dominant dimension; snaps the others to avoid multi-axis interpolation
  // artifacts (e.g. fading through white when transitioning between two saturated colors).
  // Weights: dim × 3, hue × 1 (max 0.5 for complementary), saturation × 0.5.
  async applyPrioritizedFade(
    device: LightDevice,
    from: Setting,
    to: Setting,
    durationMs: number,
    assumeOn = false,
  ) {
    if (Array.isArray(from) && Array.isArray(to) && from.length === 2 && to.length === 2) {
      await this.fadeDimTemperature(device, from, to, durationMs, assumeOn);
      return;
    }
    if (!Array.isArray(from) || !Array.isArray(to) || from.length !== 3 || to.length !== 3) {
      await this.applySimpleSetting(device, to, durationMs, assumeOn);
      return;
    }

    const [fH, fS, fL] = from as number[];
    const [tH, tS, tL] = to as number[];

    const dimScore = Math.abs(tL - fL) * 3;
    const hueScore = Math.min(Math.abs(tH - fH), 1 - Math.abs(tH - fH)) * 1;
    const satScore = Math.abs(tS - fS) * 0.5;

    if (dimScore >= hueScore && dimScore >= satScore) {
      // Dim dominates — snap color to target first (invisible while dark), then fade brightness
      if (tL > 0.01 && !assumeOn) await this.setOnOff(device, true);
      await Promise.all([
        this.setCapabilityFloat(device, 'light_hue', tH),
        this.setCapabilityFloat(device, 'light_saturation', tS),
      ]);
      await this.setCapabilityFloat(device, 'dim', tL, durationMs);
    } else if (hueScore >= satScore) {
      // Hue dominates — snap dim and saturation, fade hue only
      if (tL > 0.01 && !assumeOn) await this.setOnOff(device, true);
      await Promise.all([
        this.setCapabilityFloat(device, 'dim', tL),
        this.setCapabilityFloat(device, 'light_saturation', tS),
      ]);
      if (tL <= 0.01) await this.setOnOff(device, false);
      await this.setCapabilityFloat(device, 'light_hue', tH, durationMs);
    } else {
      // Saturation dominates — snap dim and hue, fade saturation only
      if (tL > 0.01 && !assumeOn) await this.setOnOff(device, true);
      await Promise.all([
        this.setCapabilityFloat(device, 'dim', tL),
        this.setCapabilityFloat(device, 'light_hue', tH),
      ]);
      if (tL <= 0.01) await this.setOnOff(device, false);
      await this.setCapabilityFloat(device, 'light_saturation', tS, durationMs);
    }

    this.recordKnown(device.name, to);
  }

  getKnownValues(): Map<string, Setting> {
    return this.knownValues;
  }

  setKnownValue(lightName: string, value: Setting) {
    this.knownValues.set(lightName, value);
  }

  async getLights(): Promise<LightDevice[]> {
    return this.getCachedDevices();
  }

}

export default LightController;
