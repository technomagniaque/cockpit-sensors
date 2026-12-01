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
import { errorMessage, sourceReading } from "./sources";
import type { SourceIssue, SourceReading } from "./sources";

const _ = cockpit.gettext;

// chip name of the CPU frequencies; chipDisplayName() names it after "cpufreq"
export const CPUFREQ_CHIP = "cpufreq-virtual-0";

export const isCpufreqChip = (chipName: string): boolean => chipName === CPUFREQ_CHIP;

/*
 * "<path>:<kHz>" for each CPU, "<path>:" for a CPU whose frequency could not
 * be read, and "none" without cpufreq (e.g. in most virtual machines). These
 * files are readable by everyone. Only shell builtins run in the loop, so
 * that reading the frequencies every second starts a single process.
 * SYSFS is only set by the tests.
 */
export const CPUFREQ_SCRIPT = String.raw`
sys=/sys
[ -z "$SYSFS" ] || sys=$SYSFS
found=
for f in "$sys"/devices/system/cpu/cpu[0-9]*/cpufreq/scaling_cur_freq; do
    [ -e "$f" ] || continue
    found=1
    # read sets khz even for a file without a final newline, where it fails
    khz=
    read -r khz < "$f"
    printf '%s:%s\n' "$f" "$khz"
done
[ -n "$found" ] || echo none
exit 0
`;

export const CPUFREQ_COMMAND = ["sh", "-c", CPUFREQ_SCRIPT];

const source = (): string => _("CPU frequency");

/*
 * Parse the output of CPUFREQ_COMMAND into a chip with one row per CPU
 * ("CPU 3": { freq1_input: MHz }), and the CPUs whose frequency could not be
 * read.
 */
export const parseCpufreq = (output: string): SourceReading => {
    const cpus: [number, number][] = [];
    const unreadable: number[] = [];
    for (const line of output.split("\n")) {
        const match = /\/cpu(\d+)\/cpufreq\/scaling_cur_freq:\s*(\S*)\s*$/.exec(line);
        if (!match)
            continue;
        const khz = Number(match[2]);
        if (match[2] !== "" && Number.isFinite(khz))
            cpus.push([Number(match[1]), khz / 1000]);
        else
            unreadable.push(Number(match[1]));
    }

    const issues: SourceIssue[] = [];
    if (output.trim() === "none")
        issues.push({ source: source(), reason: _("The kernel has no cpufreq driver for this CPU (usual in a virtual machine).") });
    if (unreadable.length > 0) {
        issues.push({
            source: source(),
            reason: cockpit.format(_("The frequency of these CPUs could not be read: $0"), unreadable.sort((a, b) => a - b).join(", ")),
        });
    }

    const data: SensorData = Object.create(null);
    if (cpus.length === 0)
        return sourceReading(data, issues);

    const chip: SensorChipGroup = Object.create(null);
    chip.Adapter = "cpufreq";
    for (const [cpu, mhz] of cpus.sort((a, b) => a[0] - b[0]))
        chip[`CPU ${cpu}`] = { freq1_input: Math.round(mhz) };
    data[CPUFREQ_CHIP] = chip;
    return sourceReading(data, issues);
};

// the reason why this machine has no cpufreq, once known; stop asking then
let unavailable: SourceIssue[] | null = null;

export const readCpufreq = async (): Promise<SourceReading> => {
    if (unavailable)
        return sourceReading({}, unavailable);
    try {
        const output = await cockpit.spawn(CPUFREQ_COMMAND, { err: "message" });
        const result = parseCpufreq(output);
        if (output.trim() === "none")
            unavailable = result.issues;
        return result;
    } catch (err) {
        return sourceReading({}, [{ source: source(), reason: errorMessage(err) }]);
    }
};
