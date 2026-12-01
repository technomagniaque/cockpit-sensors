/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * The sources of sensors that lm-sensors does not see (NVIDIA GPUs, RAPL,
 * cpufreq, smartctl) report why they give nothing, instead of silently
 * leaving their chips out: the page lists these reasons discreetly.
 */

import type { SensorData } from "./sensors";

// why a source, or one device of it, gives no reading, e.g. { source: "Disk /dev/sdb", reason: "asleep" }
export type SourceIssue = { source: string; reason: string };

// the chips that a source read, and the reasons for what it could not read
export type SourceReading = { data: SensorData; issues: SourceIssue[] };

export const sourceReading = (data: SensorData = {}, issues: SourceIssue[] = []): SourceReading => ({ data, issues });

// the message of an error thrown by cockpit.spawn() or anything else
export const errorMessage = (err: unknown): string => {
    const { message, problem } = (err ?? {}) as { message?: unknown, problem?: unknown };
    const text = typeof message === "string" && message.trim() ? message : typeof problem === "string" ? problem : String(err);
    return text.trim();
};
