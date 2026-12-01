// Unit tests for the chips that lm-sensors does not see; run with `npm run test:unit`

import { parseCpufreq } from "../../src/cpufreq";
import { parseDisks, smartChipName, smartTemperature } from "../../src/disks";
import { historyMetric } from "../../src/history";
import { parsePowercap, powercapChip, raplWatts } from "../../src/powercap";
import type { RaplSample } from "../../src/powercap";
import { chipDisplayName, extractSensorGroup, formatSensorValue, getReading } from "../../src/sensors";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const QUnit: any;

QUnit.module("powercap", () => {
    const output = [
        "intel-rapl:0\tpackage-0\t1000000\t262143328850",
        "intel-rapl:0:0\tcore\t400000\t262143328850",
        "intel-rapl:1\tpackage-1\t5000000\t",
        "intel-rapl:1:0\tdram\tgarbage\t1",
        "",
    ].join("\n");

    QUnit.test("parsePowercap", assert => {
        const zones = parsePowercap(output);
        assert.deepEqual(zones.map(z => z.id), ["intel-rapl:0", "intel-rapl:0:0", "intel-rapl:1"], "unreadable counters are skipped");
        assert.equal(zones[0].range, 262143328850);
        assert.equal(zones[2].range, undefined, "a missing range is undefined");
    });

    QUnit.test("raplWatts", assert => {
        assert.equal(raplWatts({ energy: 0, time: 0 }, { energy: 10e6, time: 2000 }), 5, "10 J in 2 s are 5 W");
        assert.equal(raplWatts({ energy: 90e6, time: 0 }, { energy: 10e6, time: 1000 }, 100e6), 20, "the counter wraps around at its range");
        assert.equal(raplWatts({ energy: 90e6, time: 0 }, { energy: 10e6, time: 1000 }), undefined, "no wrap without a range");
        assert.equal(raplWatts({ energy: 0, time: 1000 }, { energy: 1, time: 1000 }), undefined, "no time elapsed");
    });

    QUnit.test("powercapChip", assert => {
        const zones = parsePowercap(output);
        assert.deepEqual(powercapChip(zones, 1000, new Map()), {}, "the first reading only starts the counters");

        const previous = new Map<string, RaplSample>([
            ["intel-rapl:0", { energy: 0, time: 0 }],
            ["intel-rapl:0:0", { energy: 0, time: 0 }],
            ["intel-rapl:1", { energy: 1000000, time: 0 }],
        ]);
        const data = powercapChip(zones, 2000, previous);
        const chip = data["powercap-rapl"];
        assert.deepEqual(Object.keys(chip), ["Adapter", "package-0", "package-0 core", "package-1"], "subzones are named after their package");
        assert.equal(getReading(chip["package-0"] as Record<string, number>), 0.5);
        assert.equal(getReading(chip["package-1"] as Record<string, number>), 2);
        assert.deepEqual(Object.keys(extractSensorGroup(chip, "power")), ["package-0", "package-0 core", "package-1"]);
        assert.equal(chipDisplayName("powercap-rapl"), "CPU power (RAPL)");
        assert.equal(historyMetric("powercap-rapl", chip, "package-0", "power"), null, "no history");
    });
});

QUnit.module("cpufreq", () => {
    QUnit.test("parseCpufreq", assert => {
        const data = parseCpufreq([
            "/sys/devices/system/cpu/cpu10/cpufreq/scaling_cur_freq:800000",
            "/sys/devices/system/cpu/cpu2/cpufreq/scaling_cur_freq:3400123",
            "/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq:4600000",
            "grep: /sys/devices/system/cpu/cpu3/cpufreq/scaling_cur_freq: No such device",
            "",
        ].join("\n"));
        const chip = data["cpufreq-virtual-0"];
        assert.deepEqual(Object.keys(chip), ["Adapter", "CPU 0", "CPU 2", "CPU 10"], "sorted by CPU number");
        assert.deepEqual(chip["CPU 2"], { freq1_input: 3400 }, "kHz to MHz");
        assert.deepEqual(Object.keys(extractSensorGroup(chip, "freq")), ["CPU 0", "CPU 2", "CPU 10"]);
        assert.equal(formatSensorValue("freq", "input", 3400, false), "3400 MHz");
        assert.equal(chipDisplayName("cpufreq-virtual-0"), "CPU frequency");
        assert.equal(historyMetric("cpufreq-virtual-0", chip, "CPU 0", "freq"), null, "no history");
        assert.deepEqual(parseCpufreq(""), {}, "no cpufreq");
    });
});

QUnit.module("disks", () => {
    QUnit.test("smartTemperature", assert => {
        assert.equal(smartTemperature({ temperature: { current: 38 } }), 38);
        assert.equal(smartTemperature({ nvme_smart_health_information_log: { temperature: 41 } }), 41);
        assert.equal(smartTemperature({ ata_smart_attributes: { table: [{ id: 194, raw: { value: 0x2d00140021 } }] } }), 33,
                     "attribute 194 packs min/max in its high bytes");
        assert.equal(smartTemperature({ ata_smart_attributes: { table: [{ id: 190, raw: { value: 29 } }] } }), 29);
        assert.equal(smartTemperature({}), undefined);
    });

    QUnit.test("smartChipName", assert => {
        assert.equal(smartChipName("/dev/sda", "sat"), "smart-sda");
        assert.equal(smartChipName("/dev/nvme0", "nvme"), "smart-nvme0");
        assert.equal(smartChipName("/dev/bus/0", "megaraid,3"), "smart-bus0-megaraid3", "drives behind a RAID controller stay apart");
    });

    QUnit.test("parseDisks", assert => {
        const output = [
            "\x1e/dev/sda\tsat",
            JSON.stringify({ model_name: "WDC WD40EFRX ", serial_number: "WD-123", temperature: { current: 35 } }),
            "\x1e/dev/sdb\tsat",
            "", // in standby: no JSON
            "\x1e/dev/bus/0\tmegaraid,1",
            JSON.stringify({ model_name: "SEAGATE ST600", temperature: { current: 40 } }),
            "",
        ].join("\n");
        const data = parseDisks(output);
        assert.deepEqual(Object.keys(data), ["smart-sda", "smart-bus0-megaraid1"], "drives without a temperature are skipped");
        assert.deepEqual(data["smart-sda"], { Adapter: "/dev/sda (WD-123)", "WDC WD40EFRX": { temp1_input: 35 } });
        assert.equal(data["smart-bus0-megaraid1"].Adapter, "/dev/bus/0");
        assert.equal(chipDisplayName("smart-sda"), "Disk");
        assert.equal(historyMetric("smart-sda", data["smart-sda"], "WDC WD40EFRX", "temp"), null, "no history");
        assert.deepEqual(parseDisks(""), {}, "no smartctl");
    });
});
