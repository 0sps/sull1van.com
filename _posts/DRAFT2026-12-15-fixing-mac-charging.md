---
layout: post
title: "My MacBook Wouldn't Charge (Even After Apple Replaced the Logic Board)"
date: 2026-12-14
tags: [personal, tech]
published: true
accent_color: "#93c5fd"
---

<br>

Since March 2026, my 14-inch M1 Max MacBook Pro randomly refused to charge. It didn't matter whether I plugged in a 65W charger, a 100W charger, an Apple brick, or MagSafe. The laptop would sit there with the cable plugged in, lose battery percent by the minute, refuse to charge my phone, and sometimes stop recognizing USB devices altogether.

The weirdest part was that Apple had already replaced almost the entire computer in July. New logic board, new USB-C boards, new MagSafe board, new Touch ID board, new top case and battery. I restored my Time Machine backup onto it, and the exact same charging bug came right back. Apple ran their diagnostics, saw everything pass, and basically told me it wasn't a hardware problem.

So I walked away convinced it had to be something hiding in my software. What followed was an evening with Codex tearing apart SMC logs, deleting apps from macOS Recovery, reading leaked motherboard schematics, and getting one click away from buying $371 worth of oscilloscope microprobes, right before finding the dumbest possible fix inside the case.

<div class="post-toc post-toc--glass">
  <div class="post-toc-title">Table of Contents</div>
  <ul>
    <li><a href="#catching-the-bug-in-the-logs">Catching the bug in the logs</a></li>
    <li><a href="#blaming-my-old-apps-and-deleting-everything">Blaming my old apps (and deleting everything)</a></li>
    <li><a href="#ruling-out-macos">Ruling out macOS</a></li>
    <li><a href="#the-i2c-timing-clue-and-the-oscilloscope-plan">The I2C timing clue and the oscilloscope plan</a></li>
    <li><a href="#the-screw">The screw</a></li>
    <li><a href="#where-things-stand">Where things stand</a></li>
    <li><a href="#references">References</a></li>
  </ul>
</div>

<style>
  .cite-link { color: #0000EE !important; text-decoration: underline !important; }
  .cite-link:visited { color: #551A8B !important; }
  .ref-marker { color: #0000EE !important; text-decoration: underline !important; }
  .ref-marker:visited { color: #551A8B !important; }
  .bloat-table {
    border-collapse: collapse;
    width: auto;
    margin: 0 auto;
    font-family: sans-serif;
    font-size: calc(1em - 1px);
  }
  .bloat-table th, .bloat-table td {
    border: 1px solid var(--table-cell-border);
    text-align: left;
    padding: 6px 10px;
  }
  .bloat-table th {
    background-color: var(--table-head-bg);
  }
</style>

<br>

## Catching the bug in the logs

On December 14 around 5:24 PM, the MacBook was doing it again. A 100W USB-C charger was plugged straight into the wall and into my Mac, and the battery was sitting at 33% and draining.

When I opened Codex and asked it to check what macOS was seeing, the live power readings contradicted each other. `AdapterDetails` actually had the 100W, 20V, 5A charger on file, so the port physically saw something plugged in. At the same time, `ExternalConnected` was `No`, `SystemPowerIn` was `0 W`, and the battery was covering the whole 13.2W system load by itself.

Then, at 5:25:18 PM, without me touching the cable at all, macOS suddenly woke up and switched to AC power. Incoming power jumped to 86.6W, and the battery climbed to 34% and then 36%.

That gave us a clean window in the unified system logs. Around the 5:21 PM reboot just before that recovery, the Mac had logged **769 occurrences** of a System Management Controller (SMC) firmware error:

```text
kernel (RTBuddy) [SMC:ace.cpp:6852] Get Interrupt Mask Fail OneAceInt 0x0
```

Right as those mask errors stopped at 5:25:18 PM, the SMC fired `Elec: Elec Cause 0x200000` (95 times over about 38 seconds), followed by `0x20000000000`. Sixty-seven milliseconds later, `powerd` switched to `Source:AC`.

<div class="table-wrapper">
<table class="bloat-table">
  <thead>
    <tr>
      <th>Time</th>
      <th>What happened</th>
    </tr>
  </thead>
  <tbody>
    <tr><td>5:21 PM</td><td>Mac rebooted, SMC interrupt mask errors started</td></tr>
    <tr><td>5:24 PM</td><td>100W charger listed in adapter details, <span class="diff-neg">0 W coming in (33% battery)</span></td></tr>
    <tr><td>5:25:18 PM</td><td>769th mask error logged, followed by final power-selection event</td></tr>
    <tr><td>+67 ms</td><td><span class="diff-pos">macOS switched to AC power</span></td></tr>
    <tr><td>5:27 PM</td><td><span class="diff-pos">Drawing 86.6 W, battery up to 36%</span></td></tr>
  </tbody>
</table>
</div>

So the USB-C port was detecting the charger, and then the SMC was choking during power-source selection. The question was why.

<br>

## Blaming my old apps (and deleting everything)

My immediate suspect was **AlDente Pro**. I had used it in the past, and I never had charging problems before installing it. AlDente modifies SMC charging settings [<a href="#ref-0" class="cite-link">0</a>], so I wondered if it had left some setting stuck behind.

I had already tried AlDente's Apple Silicon reset (keep the charger plugged in, shut down completely, close the lid for two full minutes, turn it back on) [<a href="#ref-1" class="cite-link">1</a>] plenty of times, and it never helped. When Codex checked my background services, it found two leftover `launchd` override entries sitting in a SIP-protected system file: `AlDente Pro helper` (disabled) and `AlDente Pro Setapp helper` (enabled). The actual helper binaries were gone, just the database entries remained.

Because macOS blocks editing that protected `launchd` database during normal use, Codex wrote a short cleanup script that backed up the plist to my home folder and stripped only those two entries while keeping SIP turned on. I booted into macOS Recovery, ran the script in Terminal, verified it worked, and rebooted.

And it failed again almost immediately. Forty-seven `Get Interrupt Mask Fail` errors, 249 `Elec Cause 0x200000` rejections over 38.0 seconds, and `PortControllerSrdyRejectCount` climbing to 249 before AC finally kicked in.

<details class="note-card">
  <summary>FOOTNOTE ON APPLE'S JULY REPAIR PAPERWORK</summary>
  <div class="note-card-body">
    <div class="note-card-body-inner">
      <p>At one point I got paranoid that Apple never actually replaced the logic board in July and just lied to me. Codex pulled up my July 19 service confirmation and checked the 17-character replacement logic board serial (part <code>661-21301</code>, ending in <code>...M7AA</code>) against the live board in my Mac. Exact match. (Though Apple's repair terms do allow refurbished parts that pass testing.)</p>
      <p>The wilder part was sitting in the July 11 intake notes from before the board swap: Apple technicians actually witnessed the charging and USB problem in person, yet their MRI hardware diagnostic still passed. They also noted the Mac had been repaired twice in seven months and found an extremely loose, improperly seated Touch ID board from an earlier repair. At the time I didn't think much of it.</p>
    </div>
  </div>
</details>

From there I went full scorched earth on every other utility that could touch the SMC:

1. I started with **Macs Fan Control**. Codex checked 627 files, kexts, and services and found `com.crystalidea.macsfancontrol.smcwrite` was the only third-party client with an active SMC connection. I didn't think it was the culprit since I've run Macs Fan Control for ten years without a single issue, and the errors were starting before the helper even launched. Still, when the Mac dropped to 0W again, Codex quit the app and unloaded the helper completely. The Mac kept discharging at 0W (while happily recognizing my iPhone at 10 Gb/s on port 2).
2. Next I uninstalled **iStat Menus**, **Sensei**, and leftover **Trim Enabler** helpers, even though all of them were inactive. Then I booted into Recovery a second time to wipe their five leftover `launchd` records too. Fifty-three seconds after the next normal boot, it failed again with 224 `Elec Cause` events.
3. Because I've disabled SIP plenty of times in the past, I didn't want to assume the **kernel** was clean just because SIP was on today. Codex hashed my active `BootKernelCollection.kc` (124,665,856 bytes) against Apple's public macOS 27.2.1 restore image. Byte-for-byte identical. An old 2024 auxiliary collection had `macFUSE`, and zero third-party kexts were loaded [<a href="#ref-2" class="cite-link">2</a>].
4. I also checked **Apple's 80% charge limit**, which I had turned on in System Settings after ditching AlDente. During failures, `PowerUIAgent` reported `NotEngaged` and `NotChargingReason` was `128`, whereas when it legitimately paused at 80% earlier that afternoon, `NotChargingReason` was `0x1000000`.
5. Finally, during a live failure on port 3, I moved the exact same cable to **port 2** on the opposite side of the Mac. Port 2 detected the 100W charger right away, pulled 0.31W, and took 162.1 seconds (almost three minutes) to accept AC power. Codex also asked me multiple times to swap chargers and cables until I finally told it to never ask me about the charger again.

Every single software suspect I had in mind was getting crossed off, and the Mac was still refusing to charge.

<br>

## Ruling out macOS

Two experiments completely killed my Time Machine theory.

First, Codex lined up the 24 MHz hardware clock (`machTimestamp`) across four separate boots. On every single boot, `Get Interrupt Mask Fail` started **before macOS even identified the BSD root volume** (about half a second early), and on three of the four boots it even fired milliseconds before `AppleHPMBusController` loaded. No restored app from my Time Machine backup is even running when the first errors appear.

Second, there was a **macOS 27.3** update waiting, and Codex extracted the SMC firmware binary from the installer to verify it actually updated the component throwing our error (`7372.41.4` to `7372.61.1`). I installed 27.3 myself. As soon as it booted back up with the new SMC firmware, port 3 showed connected, incoming power was `0 W`, and the Mac had already logged 1,094 mask failures on startup. While the SMC firmware updated, the USB-C controller firmware (`00702100`) and `AppleHPM` driver (`3.4.4`) stayed identical.

Next we ran a 30-second sleep test. Sleeping and waking didn't fix charging, but querying the hardware right afterward turned up something bizarre. We polled the four CD3217 controllers from two different sides: through macOS (`hpmdiagnose`) and through the SMC (`smcDiagnose` / `AppleSmartBattery`).

<div class="table-wrapper">
<table class="bloat-table">
  <thead>
    <tr>
      <th>Controller</th>
      <th>macOS reads firmware</th>
      <th>SMC reads firmware</th>
      <th>SMC wake failures</th>
    </tr>
  </thead>
  <tbody>
    <tr><td>USB-C 1</td><td class="diff-pos">00702100</td><td class="diff-pos">00217000</td><td>0</td></tr>
    <tr><td>USB-C 2</td><td class="diff-pos">00702100</td><td class="diff-pos">00217000</td><td>0</td></tr>
    <tr><td>USB-C 3 (charger plugged in)</td><td class="diff-pos">00702100</td><td class="diff-neg">00000000 (blank)</td><td class="diff-neg">10</td></tr>
    <tr><td>MagSafe</td><td class="diff-pos">00702100</td><td class="diff-pos">00217000</td><td>10</td></tr>
  </tbody>
</table>
</div>

macOS could talk to port 3's CD3217 chip just fine, while the SMC thought that same chip had no firmware version at all.

To settle the Time Machine question once and for all, I booted into **macOS Recovery** and ran a read-only diagnostic script (`ports.sh`) to log charging from outside my installed OS. Then I restarted into normal macOS right after.

<div class="table-wrapper">
<table class="bloat-table">
  <thead>
    <tr>
      <th>Metric</th>
      <th>macOS Recovery</th>
      <th>Normal macOS</th>
    </tr>
  </thead>
  <tbody>
    <tr><td>USB-C port 3 detected</td><td>Yes</td><td>Yes</td></tr>
    <tr><td>SMC interrupt mask failures</td><td class="diff-neg">317</td><td class="diff-neg">420</td></tr>
    <tr><td>Power-selection events</td><td>37</td><td>3</td></tr>
    <tr><td>Delay before accepting AC</td><td>~75 seconds</td><td>106.4 seconds</td></tr>
    <tr><td>Power once accepted</td><td class="diff-pos">29.1 W</td><td class="diff-pos">64.0 W</td></tr>
  </tbody>
</table>
</div>

Recovery reproduced the exact same bug. My Time Machine backup, my apps, and my macOS install were completely innocent.

<br>

## The I2C timing clue and the oscilloscope plan

At this point we were staring at a hardware or firmware communication fault between the SMC and the CD3217 USB-C port controllers. Then Codex pulled the timestamps from a nearly 13-minute outage on 27.2.1 and found math that was way too clean to be random noise.

During that single outage from 6:34 PM to 6:47 PM:
- The SMC logged **4,864** `aceElec` `0x200000` power-selection events.
- `PortControllerSrdyRejectCount` jumped by **4,864** (`296` to `5,160`).
- `PortControllerI2cErrCount` on controller 0 jumped by 4,904 while the other three controllers only bumped by 41, 40, and 39. Subtracting that median 40 gives **4,864** excess I2C errors.
- **95 milliseconds** after event #4,864, external power turned on at 86.6W.

When we measured the intervals between those events on the 24 MHz hardware clock, they formed an exact arithmetic fingerprint:

```text
Power-source selection retry median : 150.45 ms
Interrupt mask failure median       : 251.01 ms
Combined interval when both fire    : 401.47 ms  (150.45 + 251.01 = 401.46 ms)
```

That was within 10 microseconds. The SMC's normal 150 ms retry loop was hitting a 250 ms I2C communication timeout over and over again.

On the 14-inch 2021 M1 Max (`820-02098` logic board), the CD3217 controllers actually talk to the system over two separate paths [<a href="#ref-3" class="cite-link">3</a>]. The CPU talks to them through `AppleHPM`, while the SMC has its own shared 1.2V I2C bus (`I2C_SMC_UPC_SDA`, `I2C_SMC_UPC_SCL`, and interrupt line `UPC_SMC_I2C_INT_L`) wired to all four controllers, including MagSafe:

```text
                   SMC
                    |
        I2C_SMC_UPC_SDA / SCL (1.2 V)
                    |
       +--------+---+---+--------+
       |        |       |        |
    CD3217   CD3217  CD3217   CD3217
       |        |       |        |
     USB-C    USB-C   USB-C   MagSafe
```

That single diagram explained two mysteries at once: how macOS could read port 3's firmware while the SMC couldn't, and how one bad line or controller on that shared bus could knock out charging on every USB-C port and MagSafe at the same time.

<details class="note-card">
  <summary>FOOTNOTE ON OPEN-DRAIN I2C AND TIMING MARGINS</summary>
  <div class="note-card-body">
    <div class="note-card-body-inner">
      <p>I spent a good chunk of the night asking Codex how an electrical issue on I2C actually works physically. Basically, both the SMC and the CD3217 sit on the same copper trace (<code>SDA</code> for data, <code>SCL</code> for clock), and each chip has an internal MOSFET switch connecting that wire to ground. Meanwhile, a 1.5 k&Omega; pull-up resistor (<code>RD190</code> on SDA, <code>RD191</code> on SCL) ties the wire up to a 1.2V rail (<code>PP1V2_S2</code>) [<a href="#ref-5" class="cite-link">5</a>].</p>
      <p>When both chips leave their switches open, the resistor charges the trace up to 1.2V (a binary 1). When either chip closes its MOSFET, it pulls the wire down to ~0V (a binary 0). Dropping the wire to zero is almost instant, while climbing back up to 1.2V depends on the RC time constant of the resistor and trace capacitance.</p>
      <p>Two things can go wrong here. If one chip misses a clock pulse and leaves its MOSFET closed waiting for the next clock edge while the SMC waits for the wire to rise, you get a bus deadlock [<a href="#ref-4" class="cite-link">4</a>]. Or, if the rising edge is slightly too slow, both chips can sample the rising voltage right around their switching thresholds and disagree on whether a bit was 0 or 1, kicking off another 250 ms timeout until temperature or voltage drifts by a few nanoseconds.</p>
    </div>
  </div>
</details>

To actually see what was happening on the wire, I wanted to hook up my **Rigol DS1054Z** oscilloscope. Boardview sites wanted $25 for a 3-month subscription, so I tracked down a public `820-02098` boardview file instead. Codex decoded its 5,020 components, 19,159 pins, and 1,138 test points into an interactive HTML map.

I took the bottom cover off the MacBook and snapped macro photos of the board. Codex matched the landmarks in my photo to **J5101**, an unused battery debug pad array on the exposed face of the board. All three signals (`I2C_SMC_UPC_SDA`, `I2C_SMC_UPC_SCL`, and `UPC_SMC_I2C_INT_L`) sit right there in two neat columns of eight pads next to ground ring `PG0406`.

The catch is those pads have a **0.35 mm** center-to-center pitch. A normal handheld Rigol probe would immediately slip and short adjacent pins (one nearby gold pad carries a 3.8V rail), and in 1X mode the probe alone adds 50 pF of capacitance (roughly 63.5 ns of extra rise time on a 1.5 k&Omega; pull-up). So we spec'd out hands-free **Sensepeek PCBite SQ500** needle probes [<a href="#ref-6" class="cite-link">6</a>] (9 pF capacitance, 0.30 mm minimum angled spacing, leaving 56 micrometers of clearance between SDA and INT). Two probes and the XL magnetic baseplate came out to **$371**.

<br>

## The screw

Right before buying $371 worth of probe arms, I noticed something while the bottom case was still off from taking those board photos.

One of the big **T5 logic board mounting screws** near the fans, the one that threads into a little gold ring on the board, was completely unscrewed and sitting loose.

According to Apple's official 14-inch MacBook Pro repair manual [<a href="#ref-7" class="cite-link">7</a>], it's one of four T5 logic board screws (Apple part `923-07039`), specifically the lower-right one in their diagram. Around **9:30 PM** on December 14, I screwed it back down and put the bottom cover back on.

The next morning, I asked Codex to check the logs.

<div class="table-wrapper">
<table class="bloat-table">
  <thead>
    <tr>
      <th>Measurement</th>
      <th>Before tightening screw</th>
      <th>After 9:30 PM</th>
    </tr>
  </thead>
  <tbody>
    <tr><td>SMC interrupt mask failures</td><td class="diff-neg">Hundreds</td><td class="diff-pos">0</td></tr>
    <tr><td>Power-selection rejections (<code>SrdyReject</code>)</td><td class="diff-neg">Thousands</td><td class="diff-pos">0</td></tr>
    <tr><td>New controller I2C errors</td><td class="diff-neg">Frequent</td><td class="diff-pos">0</td></tr>
    <tr><td>Charging dropouts</td><td class="diff-neg">Multiple</td><td class="diff-pos">0</td></tr>
    <tr><td>Time to accept AC power</td><td class="diff-neg">53 s to 15+ min</td><td class="diff-pos">231 ms and 315 ms</td></tr>
  </tbody>
</table>
</div>

At 7:23:16.647 AM, port 3 saw the charger. By 7:23:16.878 AM (231 milliseconds later), the Mac accepted AC power and charged smoothly from 31% right up to my 80% limit at an average of 62.8W. At 9:12 AM, a second plug-in took 315 milliseconds and pulled 62.4W. All four `PortControllerI2cErrCount` counters sat completely frozen at `616 / 594 / 599 / 518` from 9:13 PM the night before through the morning.

How could a single loose mounting screw cause a nine-month charging nightmare that survived a logic board replacement? Three mechanisms make a lot of sense:

1. That exposed gold ring under the screw is a conductive mounting pad. Without the screw clamping the board down to the chassis, the ground return path or EMI shielding around that corner of the board can get flaky.
2. Without that T5 fastener holding the corner flat, board flex can push a marginal solder joint or board-to-board connection slightly out of contact. Remember that July 11 Apple intake note where they already found an improperly seated, extremely loose Touch ID board from an earlier repair? If screws weren't torqued down properly (or backed out over time), the replacement board could easily run into the exact same physical issue.
3. A loose metal screw sitting free inside the case can intermittently touch components or disturb nearby rails. Components tied to our `PP1V2_S2` 1.2V I2C pull-up supply sit roughly 11 mm away from that exact screw hole.

<br>

## Where things stand

To be fair, it's only been since last night. We have about half a day of uptime and two clean morning charging sessions, so I'm still going to watch those four `PortControllerI2cErrCount` numbers over the next few days before I call it permanently solved.

For now, though, I'm holding off on buying the $371 oscilloscope probes.

Looking back, it's pretty funny how convinced I was that some leftover daemon in my Time Machine backup was sabotaging my MacBook. I wiped four utility apps, ran cleanup scripts in macOS Recovery twice, updated the OS, and learned way more about open-drain MOSFET pull-ups than I ever expected to, and the fix might have just been tightening one screw Apple left loose.

<br>

## References

<p id="ref-0"><a href="https://apphousekitchen.com/how-to-uninstall-aldente-pro/" class="ref-marker">[0]</a> AppHouseKitchen, How to Uninstall AlDente Pro: <a href="https://apphousekitchen.com/how-to-uninstall-aldente-pro/">https://apphousekitchen.com/how-to-uninstall-aldente-pro/</a></p>
<p id="ref-1"><a href="https://apphousekitchen.com/faq/" class="ref-marker">[1]</a> AppHouseKitchen, AlDente FAQ (Apple Silicon SMC reset steps): <a href="https://apphousekitchen.com/faq/">https://apphousekitchen.com/faq/</a></p>
<p id="ref-2"><a href="https://support.apple.com/guide/security/sec8e454101b/web" class="ref-marker">[2]</a> Apple Platform Security, Startup disk security policy control on a Mac with Apple silicon: <a href="https://support.apple.com/guide/security/sec8e454101b/web">https://support.apple.com/guide/security/sec8e454101b/web</a></p>
<p id="ref-3"><a href="https://lkml.indiana.edu/hypermail/linux/kernel/2109.2/10295.html" class="ref-marker">[3]</a> Linux Kernel Mailing List, Apple CD3217 / Type-C PHY driver discussion (SMC I2C and interrupt path): <a href="https://lkml.indiana.edu/hypermail/linux/kernel/2109.2/10295.html">https://lkml.indiana.edu/hypermail/linux/kernel/2109.2/10295.html</a></p>
<p id="ref-4"><a href="https://www.ti.com/lit/an/scpa069/scpa069.pdf" class="ref-marker">[4]</a> Texas Instruments, I2C Bus Lockup and False Clock Edges (SCPA069): <a href="https://www.ti.com/lit/an/scpa069/scpa069.pdf">https://www.ti.com/lit/an/scpa069/scpa069.pdf</a></p>
<p id="ref-5"><a href="https://openboarddata.org/?a=showboardsolutions&bpath=laptops%2Fapple%2F820-02098" class="ref-marker">[5]</a> OpenBoardData, Apple 820-02098 reference measurements (RD190, RD191, I2C_SMC_UPC): <a href="https://openboarddata.org/?a=showboardsolutions&bpath=laptops%2Fapple%2F820-02098">https://openboarddata.org/?a=showboardsolutions&bpath=laptops%2Fapple%2F820-02098</a></p>
<p id="ref-6"><a href="https://www.batronix.com/files/Sensepeek/2024/UG-SQXX0.pdf#page=40" class="ref-marker">[6]</a> Sensepeek, SQ Series Handsfree Oscilloscope Probes User Guide: <a href="https://www.batronix.com/files/Sensepeek/2024/UG-SQXX0.pdf#page=40">https://www.batronix.com/files/Sensepeek/2024/UG-SQXX0.pdf#page=40</a></p>
<p id="ref-7"><a href="https://support.apple.com/en-us/100560" class="ref-marker">[7]</a> Apple Repair Manual, MacBook Pro (14-inch, 2021) Logic Board Replacement (T5 screws 923-07039): <a href="https://support.apple.com/en-us/100560">https://support.apple.com/en-us/100560</a></p>
