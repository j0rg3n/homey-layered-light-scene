'use strict';

import { LightController, settingsClose } from './light-controller';
import { SegmentInfo } from './scene-manager';
import { LightDevice } from './interfaces';

function createMockDevice(name = 'alice', id = 'dev-1'): LightDevice {
  return {
    id,
    name,
    class: 'light',
    capabilitiesObj: {
      dim: { min: 0, max: 1 },
      onoff: { min: 0, max: 1 },
      light_temperature: { min: 0, max: 1 },
      light_hue: { min: 0, max: 1 },
      light_saturation: { min: 0, max: 1 },
    },
    setCapabilityValue: jest.fn().mockResolvedValue(undefined),
  };
}

function createController(): LightController {
  const deviceProvider = { getDevices: jest.fn().mockResolvedValue([]) };
  return new LightController({ deviceProvider });
}

describe('LightController', () => {
  // Issue #5: applyTransition starts from fromValue, not from 0
  describe('applyTransition', () => {
    test('starts fade from fromValue, not from zero', async () => {
      const device = createMockDevice();
      const controller = createController();

      // Fade from [0.5] to [1.0] over 200ms
      await controller.applyTransition(device, [0.5], [1.0], 200);

      const { calls } = (device.setCapabilityValue as jest.Mock).mock;
      // First dim call should be close to 0.5 (not 0)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dimCalls = calls.filter((c: any) => c[0].capabilityId === 'dim');
      expect(dimCalls.length).toBeGreaterThan(0);
      const firstDimValue = dimCalls[0][0].value;
      expect(firstDimValue).toBeGreaterThan(0.4); // started from ~0.5, not 0
    });
  });

  // Issue #4: emitInterpolation sends hardware fade commands with duration
  describe('emitInterpolation', () => {
    test('sends current value immediately then target with duration', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.emitInterpolation(device, [0.3], [0.8], 2000);

      const { calls } = (device.setCapabilityValue as jest.Mock).mock;
      const dimCalls = calls
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((c: any) => c[0].capabilityId === 'dim')
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((c: any) => ({ value: c[0].value, duration: c[0].opts?.duration }));

      // First call: current value [0.3], no duration
      expect(dimCalls[0].value).toBeCloseTo(0.3, 2);
      expect(dimCalls[0].duration).toBeFalsy();

      // Second call: target [0.8] WITH duration 2000
      expect(dimCalls[1].value).toBeCloseTo(0.8, 2);
      // The duration is what is left of the segment when the fade is sent: a few ms are spent on the snap
      expect(dimCalls[1].duration).toBeGreaterThan(1900);
      expect(dimCalls[1].duration).toBeLessThanOrEqual(2000);
    });

    test('skips hardware fade when durationMs is 0', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.emitInterpolation(device, [0.3], [0.8], 0);

      const { calls } = (device.setCapabilityValue as jest.Mock).mock;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dimCalls = calls.filter((c: any) => c[0].capabilityId === 'dim');

      // Only one dim call (immediate snap to target), no duration call
      expect(dimCalls.length).toBe(1);
    });

    test('applySimpleSetting passes duration through to capability calls', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.applySimpleSetting(device, [0.7], 1500);

      const dimCall = (device.setCapabilityValue as jest.Mock).mock.calls
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .find((c: any) => c[0].capabilityId === 'dim');
      expect(dimCall![0].opts.duration).toBe(1500);
    });
  });
  // Command economy: no command that changes nothing, and fades measured from evaluation start
  describe('command economy', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const callsOf = (device: LightDevice) => (device.setCapabilityValue as jest.Mock).mock.calls.map((c: any) => ({ ...c[0], duration: c[0].opts?.duration }));
    const clear = (device: LightDevice) => (device.setCapabilityValue as jest.Mock).mockClear();

    afterEach(() => jest.restoreAllMocks());

    test('skips the snap when the light is already at the start position', async () => {
      const device = createMockDevice();
      const controller = createController();
      await controller.applySimpleSetting(device, [0.5]);
      clear(device);

      await controller.emitInterpolation(device, [0.5], [0.9], 2000);

      const calls = callsOf(device);
      expect(calls).toHaveLength(1);
      expect(calls[0].capabilityId).toBe('dim');
      expect(calls[0].value).toBeCloseTo(0.9, 2);
      expect(calls[0].duration).toBeGreaterThan(0);
    });

    test('snaps when the known value differs from the start position', async () => {
      const device = createMockDevice();
      const controller = createController();
      await controller.applySimpleSetting(device, [0.2]);
      clear(device);

      await controller.emitInterpolation(device, [0.5], [0.9], 2000);

      const dims = callsOf(device).filter((c) => c.capabilityId === 'dim');
      expect(dims).toHaveLength(2);
      expect(dims[0].value).toBeCloseTo(0.5, 2);
      expect(dims[0].duration).toBeFalsy();
    });

    test('never skips the snap when the known value is dark', async () => {
      const device = createMockDevice();
      const controller = createController();
      await controller.applySimpleSetting(device, [0]);
      clear(device);

      await controller.emitInterpolation(device, [0], [0.8], 2000);

      const calls = callsOf(device);
      expect(calls.some((c) => c.capabilityId === 'onoff' && c.value === false)).toBe(true);
    });

    test('does not send onoff=true twice when the snap already turned the light on', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.emitInterpolation(device, [0.5], [0.9], 2000);

      const ons = callsOf(device).filter((c) => c.capabilityId === 'onoff' && c.value === true);
      expect(ons).toHaveLength(1);
    });

    test('fading up from dark still sends onoff=true before the fade', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.emitInterpolation(device, [0], [0.8], 2000);

      const calls = callsOf(device);
      const onIdx = calls.findIndex((c) => c.capabilityId === 'onoff' && c.value === true);
      const fadeIdx = calls.findIndex((c) => c.capabilityId === 'dim' && c.duration);
      expect(onIdx).toBeGreaterThan(-1);
      expect(onIdx).toBeLessThan(fadeIdx);
    });

    test('the fade gets the time left when it is sent, not the time left at evaluation start', async () => {
      let clock = 10_000;
      jest.spyOn(Date, 'now').mockImplementation(() => clock);
      const device = createMockDevice();
      (device.setCapabilityValue as jest.Mock).mockImplementation(async () => {
        clock += 300;
      });
      const controller = createController();

      await controller.emitInterpolation(device, [0.3], [0.8], 2000);

      // The snap sends dim and onoff in parallel: 2 x 300 ms before the fade goes out
      const fade = callsOf(device).find((c) => c.capabilityId === 'dim' && c.duration);
      expect(fade.duration).toBe(1400);
    });

    test('sets the target directly when the segment is over before the fade could be sent', async () => {
      let clock = 10_000;
      jest.spyOn(Date, 'now').mockImplementation(() => clock);
      const device = createMockDevice();
      (device.setCapabilityValue as jest.Mock).mockImplementation(async () => {
        clock += 1000;
      });
      const controller = createController();

      await controller.emitInterpolation(device, [0.3], [0.8], 500);

      const dims = callsOf(device).filter((c) => c.capabilityId === 'dim');
      expect(dims[dims.length - 1].value).toBeCloseTo(0.8, 2);
      expect(dims.some((c) => c.duration)).toBe(false);
    });

    test('a failed command drops the known value so the next evaluation re-sends it', async () => {
      const device = createMockDevice();
      (device.setCapabilityValue as jest.Mock).mockRejectedValue(new Error('timeout'));
      const controller = createController();

      await controller.applySimpleSetting(device, [0.5]);

      expect(controller.getKnownValues().has(device.name)).toBe(false);
    });

    test('records on/off/null as known values', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.applySimpleSetting(device, false);
      expect(controller.getKnownValues().get(device.name)).toBe(false);
      await controller.applySimpleSetting(device, null);
      expect(controller.getKnownValues().get(device.name)).toBeNull();
    });

    describe('hold and step segments (applySceneInfo)', () => {
      const hold = (value: SegmentInfo['value']): SegmentInfo => ({ value, transition: null, segmentRemainingMs: 1000 });

      test('sends nothing when the light already holds the value', async () => {
        const device = createMockDevice();
        const controller = new LightController({ deviceProvider: { getDevices: jest.fn().mockResolvedValue([device]) } });
        await controller.applySimpleSetting(device, [0.6]);
        clear(device);

        await controller.applySceneInfo(new Map([[device.name, hold([0.6])]]), { [device.name]: [0.6] });

        expect(callsOf(device)).toHaveLength(0);
      });

      test('sends the value when it differs from the known one', async () => {
        const device = createMockDevice();
        const controller = new LightController({ deviceProvider: { getDevices: jest.fn().mockResolvedValue([device]) } });
        await controller.applySimpleSetting(device, [0.6]);
        clear(device);

        await controller.applySceneInfo(new Map([[device.name, hold([0.3])]]), { [device.name]: [0.3] });

        expect(callsOf(device).some((c) => c.capabilityId === 'dim' && Math.abs(c.value - 0.3) < 0.01)).toBe(true);
      });

      test('turning off after an on value is not mistaken for an unchanged light', async () => {
        const device = createMockDevice();
        const controller = new LightController({ deviceProvider: { getDevices: jest.fn().mockResolvedValue([device]) } });
        await controller.applySimpleSetting(device, [0.6]);
        await controller.applySimpleSetting(device, null);
        clear(device);

        await controller.applySceneInfo(new Map([[device.name, hold([0.6])]]), { [device.name]: [0.6] });

        expect(callsOf(device).length).toBeGreaterThan(0);
      });
    });
  });

  describe('settingsClose', () => {
    test('treats positions within one 8-bit step as the same', () => {
      expect(settingsClose([0.5], [0.5 + 1 / 300])).toBe(true);
      expect(settingsClose([0.5], [0.52])).toBe(false);
    });

    test('compares hue around the circle', () => {
      expect(settingsClose([0.999, 1, 0.5], [0.001, 1, 0.5])).toBe(true);
      expect(settingsClose([0.1, 1, 0.5], [0.9, 1, 0.5])).toBe(false);
    });

    test('is false for undefined, mixed shapes and different lengths', () => {
      expect(settingsClose(undefined, [0.5])).toBe(false);
      expect(settingsClose([0.5], true)).toBe(false);
      expect(settingsClose([0.5], [0.5, 0.5])).toBe(false);
      expect(settingsClose(null, null)).toBe(true);
      expect(settingsClose(true, true)).toBe(true);
    });
  });
  // A brightness fade must not share the wire with other axes: on older Zigbee bulbs a temperature
  // command during the fade cancels it (measured), so the fade carries one axis and goes last.
  describe('one axis per fade', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const callsOf = (device: LightDevice) => (device.setCapabilityValue as jest.Mock).mock.calls.map((c: any) => ({ ...c[0], duration: c[0].opts?.duration }));

    test('a dim ramp with constant temperature sends no temperature command with a duration', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.emitInterpolation(device, [0, 1], [0.5, 1], 3000);

      const timed = callsOf(device).filter((c) => c.duration);
      expect(timed).toHaveLength(1);
      expect(timed[0].capabilityId).toBe('dim');
    });

    test('an unchanged temperature is not sent again once known', async () => {
      const device = createMockDevice();
      const controller = createController();
      await controller.applySimpleSetting(device, [0.2, 0.7]);
      (device.setCapabilityValue as jest.Mock).mockClear();

      await controller.applySimpleSetting(device, [0.4, 0.7]);

      expect(callsOf(device).some((c) => c.capabilityId === 'light_temperature')).toBe(false);
    });

    test('when brightness dominates, temperature is set first without a duration and the dim fade goes last', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.emitInterpolation(device, [0.2, 0.2], [0.9, 0.5], 3000);

      const calls = callsOf(device);
      const fadeIdx = calls.findIndex((c) => c.duration);
      expect(calls[fadeIdx].capabilityId).toBe('dim');
      expect(calls.filter((c) => c.duration)).toHaveLength(1);
      expect(fadeIdx).toBe(calls.length - 1);
      const tempSetIdx = calls.findIndex((c) => c.capabilityId === 'light_temperature' && Math.abs(c.value - 0.5) < 0.01);
      expect(tempSetIdx).toBeGreaterThan(-1);
      expect(tempSetIdx).toBeLessThan(fadeIdx);
    });

    test('when temperature dominates, brightness is set first and the temperature fade goes last', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.emitInterpolation(device, [0.5, 0.0], [0.55, 1.0], 3000);

      const calls = callsOf(device);
      const fadeIdx = calls.findIndex((c) => c.duration);
      expect(calls[fadeIdx].capabilityId).toBe('light_temperature');
      expect(calls.filter((c) => c.duration)).toHaveLength(1);
      expect(fadeIdx).toBe(calls.length - 1);
    });

    test('fading to dark with constant temperature sends nothing after the fade command', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.emitInterpolation(device, [0.5, 1], [0, 1], 3000);

      const calls = callsOf(device);
      const fadeIdx = calls.findIndex((c) => c.duration);
      expect(calls[fadeIdx].capabilityId).toBe('dim');
      expect(fadeIdx).toBe(calls.length - 1);
    });
  });
  // The Homey API client reads the transition time from opts.duration and silently drops anything else,
  // so a top-level duration means every "hardware fade" is a plain jump.
  describe('duration reaches the Homey API', () => {
    type SentArgs = { capabilityId: string; opts?: { duration?: number } };
    const sentArgs = (device: LightDevice): SentArgs[] => (device.setCapabilityValue as jest.Mock).mock.calls.map(([a]) => a as SentArgs);

    test('timed commands carry opts.duration and no top-level duration', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.applySimpleSetting(device, [0.7], 1500);

      const dimArg = sentArgs(device).find((a) => a.capabilityId === 'dim');
      expect(dimArg!.opts).toEqual({ duration: 1500 });
      expect(dimArg).not.toHaveProperty('duration');
    });

    test('untimed commands carry no opts', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.applySimpleSetting(device, [0.7]);

      expect(sentArgs(device).every((a) => a.opts === undefined)).toBe(true);
    });

    test('onoff fades carry opts.duration too', async () => {
      const device = createMockDevice();
      const controller = createController();

      await controller.setOnOff(device, false, 2000);

      expect((device.setCapabilityValue as jest.Mock).mock.calls[0][0].opts).toEqual({ duration: 2000 });
    });
  });
});
