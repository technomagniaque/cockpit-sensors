/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Temperatures of the drives that lm-sensors does not see, read with
 * smartctl (smartmontools): SATA and SAS drives without the drivetemp
 * module, drives behind RAID controllers (e.g. megaraid), and NVMe drives
 * whose kernel exports no hwmon sensor. Drives that already have a hwmon
 * sensor (nvme, drivetemp) are skipped, as lm-sensors shows them.
 *
 * SMART data changes slowly and reading it can wake a controller, so the
 * drives are read at most every DISK_INTERVAL, in the background, and
 * sleeping drives are not woken up (-n standby).
 *
 * Ported from the nvme and smartctl providers of bryamzxz/cockpit-sensors;
 * smartctl reads NVMe drives too, so nvme-cli is not needed.
 */

import cockpit from "cockpit";

import type { SensorChipGroup, SensorData } from "./sensors";

export const DISK_INTERVAL = 60 * 1000;

// chip names of these drives start with this, e.g. "smart-sda"
export const SMART_CHIP_PREFIX = "smart-";

export const isSmartChip = (chipName: string): boolean => chipName.startsWith(SMART_CHIP_PREFIX);

// separates the drives in the output of DISKS_SCRIPT
const RECORD = "\x1e";

/*
 * For each drive that smartctl finds and that has no hwmon sensor: a line
 * RECORD<device>\t<type>, then smartctl's JSON for it. smartctl's exit
 * status is a bit mask that is not 0 for many harmless conditions (a drive
 * in standby, an old error in its log), so it is ignored.
 */
export const DISKS_SCRIPT = String.raw`
command -v smartctl >/dev/null || exit 0
smartctl --scan 2>/dev/null | while read -r dev opt type rest; do
    [ "$opt" = "-d" ] || type=auto
    name=$(basename "$dev")
    covered=
    for hwmon in /sys/class/block/$name/device/hwmon/hwmon* /sys/class/nvme/$name/hwmon* /sys/class/nvme/$name/device/hwmon/hwmon*; do
        [ -e "$hwmon" ] && covered=1
    done
    [ -n "$covered" ] && continue
    printf '\036%s\t%s\n' "$dev" "$type"
    smartctl -n standby -i -A -j -d "$type" "$dev" 2>/dev/null
done
exit 0
`;

type SmartAttribute = { id?: number; raw?: { value?: number } };
type SmartReport = {
    model_name?: string;
    serial_number?: string;
    temperature?: { current?: number };
    ata_smart_attributes?: { table?: SmartAttribute[] };
    nvme_smart_health_information_log?: { temperature?: number };
};

/*
 * The temperature of a drive in °C: smartctl's own reading, else the raw
 * value of ATA attribute 194 (Temperature_Celsius) or 190
 * (Airflow_Temperature_Cel), whose low byte is the temperature.
 */
export const smartTemperature = (report: SmartReport): number | undefined => {
    const current = report.temperature?.current ?? report.nvme_smart_health_information_log?.temperature;
    if (typeof current === "number" && Number.isFinite(current))
        return current;
    const table = report.ata_smart_attributes?.table ?? [];
    for (const id of [194, 190]) {
        const raw = table.find(attr => attr.id === id)?.raw?.value;
        if (typeof raw === "number" && Number.isFinite(raw))
            return raw & 0xff;
    }
    return undefined;
};

// "/dev/sda" -> "smart-sda", "/dev/bus/0" with "megaraid,3" -> "smart-bus0-megaraid3"
export const smartChipName = (device: string, type: string): string => {
    const clean = (s: string) => s.replace(/^\/dev\//, "").replace(/[^A-Za-z0-9]/g, "");
    return SMART_CHIP_PREFIX + clean(device) + (/^(auto|sat|scsi|ata|nvme)$/.test(type) ? "" : `-${clean(type)}`);
};

// parse the output of DISKS_SCRIPT into one chip per drive whose temperature is known
export const parseDisks = (output: string): SensorData => {
    const data: SensorData = Object.create(null);

    for (const record of output.split(RECORD).slice(1)) {
        const newline = record.indexOf("\n");
        const [device, type = "auto"] = record.slice(0, newline === -1 ? undefined : newline).split("\t");
        let report: SmartReport;
        try {
            report = JSON.parse(record.slice(newline + 1));
        } catch {
            continue; // a drive in standby, or an old smartctl without JSON
        }
        const temperature = smartTemperature(report);
        if (!device || temperature === undefined)
            continue;

        const chip: SensorChipGroup = Object.create(null);
        const model = report.model_name?.trim();
        const serial = report.serial_number?.trim();
        chip.Adapter = serial ? `${device} (${serial})` : device;
        chip[model || device] = { temp1_input: temperature };
        data[smartChipName(device, type)] = chip;
    }

    return data;
};

// the drives as last read, the time of that reading, and whether a reading is running
let cache: SensorData = {};
let lastRead = 0;
let reading = false;

// start reading the drives in the background when the last reading is old
const refreshDisks = (): void => {
    if (reading || Date.now() - lastRead < DISK_INTERVAL)
        return;
    reading = true;
    cockpit.spawn(["sh", "-c", DISKS_SCRIPT], { err: "ignore", superuser: "try" })
            .then((output: string) => { cache = parseDisks(output) })
            .catch(() => { cache = {} })
            .finally(() => {
                lastRead = Date.now();
                reading = false;
            });
};

// the drives as last read; starts a new reading when that one is old
export const readDisks = (): SensorData => {
    refreshDisks();
    return cache;
};
