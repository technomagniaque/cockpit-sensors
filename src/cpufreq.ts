/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Current frequency of each logical CPU, from the kernel's cpufreq
 * framework (/sys/devices/system/cpu/cpu<N>/cpufreq/scaling_cur_freq, in
 * kHz), which lm-sensors does not report. Shown as one more chip with a
 * "freq" sensor per CPU.
 *
 * Ported from the cpufreq provider of bryamzxz/cockpit-sensors.
 */

import cockpit from "cockpit";

import type { SensorChipGroup, SensorData } from "./sensors";

// chip name of the CPU frequencies; chipDisplayName() names it after "cpufreq"
export const CPUFREQ_CHIP = "cpufreq-virtual-0";

export const isCpufreqChip = (chipName: string): boolean => chipName === CPUFREQ_CHIP;

// "<path>:<kHz>" for each CPU; these files are readable by everyone
export const CPUFREQ_COMMAND = ["sh", "-c", "grep -H . /sys/devices/system/cpu/cpu[0-9]*/cpufreq/scaling_cur_freq; exit 0"];

// parse the output of CPUFREQ_COMMAND into a chip with one row per CPU ("CPU 3": { freq1_input: MHz })
export const parseCpufreq = (output: string): SensorData => {
    const cpus: [number, number][] = [];
    for (const line of output.split("\n")) {
        const match = /\/cpu(\d+)\/cpufreq\/scaling_cur_freq:\s*(\d+)\s*$/.exec(line);
        if (match)
            cpus.push([Number(match[1]), Number(match[2]) / 1000]);
    }

    const data: SensorData = Object.create(null);
    if (cpus.length === 0)
        return data;

    const chip: SensorChipGroup = Object.create(null);
    chip.Adapter = "cpufreq";
    for (const [cpu, mhz] of cpus.sort((a, b) => a[0] - b[0]))
        chip[`CPU ${cpu}`] = { freq1_input: Math.round(mhz) };
    data[CPUFREQ_CHIP] = chip;
    return data;
};

// whether this machine has cpufreq; stop asking once it is known not to
let available = true;

export const readCpufreq = async (): Promise<SensorData> => {
    if (!available)
        return {};
    try {
        const data = parseCpufreq(await cockpit.spawn(CPUFREQ_COMMAND, { err: "ignore" }));
        if (Object.keys(data).length === 0)
            available = false;
        return data;
    } catch {
        return {};
    }
};
