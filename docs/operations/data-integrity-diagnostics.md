# PR0 ตรวจความสอดคล้องของข้อมูลแบบอ่านอย่างเดียว

> **PR8A** ดู [คู่มือยกเลิกโควตา](storage-quota-retirement.md) ยอดบัญชีเดิมหยุดเปลี่ยนแล้ว ข้อมูลโควตา การจำแนกและการจำลองนโยบายด้านล่างมีไว้เทียบประวัติเท่านั้น ห้ามใช้ผลหรือ manifest นี้สั่งซ่อม

ใช้เก็บ baseline ก่อนพิจารณาแก้ข้อมูลหรือพฤติกรรมระบบ อ้างอิง main ที่ `aea6e10c73bb8ce03334601cc78cfbb4f9c2a37f` ตรงกับรอบ review เดิม ใช้ผลประกอบการตรวจสอบโดยคน ห้ามใช้เป็นคำสั่งลบหรือแก้ข้อมูล

## เตรียมก่อนรันบน Ubuntu

- [ ] ยืนยัน release, ฐานข้อมูล, ช่วงเวลา, ผู้รับผิดชอบ และ backup ที่กู้คืนได้ ตรวจ Node.js 24.22.1 ตาม CI หรือ Node 22 LTS ตั้งแต่ 22.18 ที่อ่าน TypeScript แบบลบชนิดข้อมูลได้ ต้องมี source ของ constants, `prisma/migrations` และ Prisma Client 6 ที่ generate แล้วตามขั้นตอนติดตั้งเดิม ไม่ต้องลงเครื่องมือ global
- [ ] ให้ DBA เตรียมบัญชีเฉพาะจาก host ที่จำกัด ใช้ secret สุ่มจากระบบจัดการความลับ แยกจากบัญชีแอปและ migration ให้เฉพาะ SELECT รายตารางในฐานเป้าหมาย ได้แก่ `User`, `Program`, `Project`, `ProjectCoOwner`, `UserFile`, `AttachmentFile`, `ProjectReport`, `auth_sessions`, `document_idempotency`, `ContractCounter`, `NotificationEvent`, `NotificationRecipient`, `audit_logs` และ `_prisma_migrations` ให้ดู grant ของตัวเองและตัวแปรระบบที่อ่านได้ตามปกติ ไม่ต้องมี FILE, PROCESS, สิทธิ์เขียน, GRANT OPTION หรือ role เพิ่ม
- [ ] ตรวจสิทธิ์จริงร่วมกับ DBA รวมถึง mandatory roles และ proxy เครื่องมืออ่าน `SHOW GRANTS` และยอมรับรูปแบบตรงของ USAGE หรือ SELECT เท่านั้น การตรวจนี้ไม่รับรองขอบเขตทุก grant หรือสิทธิ์แฝงทั้งหมด หากตรวจไม่ได้ให้หยุดและตรวจบัญชี ห้ามเปลี่ยนไปใช้บัญชีแอป
- [ ] ใช้ OS account ที่อ่านได้เท่าที่จำเป็น ควรใช้ mount อ่านอย่างเดียว ตรวจ `readlink -f storage` และ `findmnt -T storage` เทียบกับ volume ที่คาดไว้ ต้องเห็น documents, attachments, reports จริง ห้ามสร้างโฟลเดอร์เปล่าเพื่อให้ตรวจผ่าน
- [ ] ตรวจตารางงานและโหลดก่อนเลือกเวลา โดยเฉพาะ deep ให้รันช่วง traffic ต่ำ `USER_PURGE_ENABLED` และ `FILE_DELETION_RECONCILIATION_ENABLED` อาจเปิด worker อัตโนมัติใน production การปิด worker ใน process ไม่ได้ปิด scheduler ภายนอกที่เรียก internal API เสมอไป PR0 ไม่ปรับการตั้งค่าเหล่านี้

## วิธีใช้

ใช้ shell แยกที่ไม่มี secrets ของแอป ปิด shell tracing ป้อน URL ผ่าน secret manager หรือ prompt แบบซ่อน ห้ามใส่ค่าจริงลง history, Git, log หรือ command line รูปแบบตัวอย่าง `mysql://READER:ENCODED_PASSWORD@127.0.0.1:3307/DB_NAME` ใช้ percent encoding กับอักขระพิเศษ ไม่รับ query string หรือ fragment ใช้ loopback หรือ tunnel ที่ปลอดภัย ไม่ส่งผ่านเครือข่ายเปิด

```bash
cd /opt/grant_online
npm run diagnostics:integrity -- --help
set +x
umask 077
read -rs -p 'Diagnostics URL: ' DIAGNOSTICS_DATABASE_URL
echo
export DIAGNOSTICS_DATABASE_URL
npm run diagnostics:integrity
npm run --silent diagnostics:integrity -- --mode=quick > "$HOME/pr0-quick.txt"
npm run --silent diagnostics:integrity -- --mode=quick --format=json > "$HOME/pr0-quick.json"
npm run --silent diagnostics:integrity -- --mode=deep --storage-root=/opt/grant_online/storage \
  --batch-size=200 --concurrency=2 --sample-limit=10 --format=json > "$HOME/pr0-deep.json"
rc=$?
unset DIAGNOSTICS_DATABASE_URL
printf 'exit %s\n' "$rc"
```

ตรวจ `$?` ทันทีหลังแต่ละคำสั่ง ใช้ชื่อไฟล์ใหม่ทุกครั้ง เก็บนอก storage จำกัดการเข้าถึงตามอายุรายงาน การ redirect เป็นการเขียนโดย shell เท่านั้น โปรแกรมส่งผลทาง stdout และข้อผิดพลาดทาง stderr ห้ามรวม stream ใช้ `--silent` เพื่อกันหัวข้อ npm ปน JSON การตั้งค่าผิดอาจไม่มีรายงาน

ค่าเริ่มต้น quick และ text ไม่แตะ storage ไม่อ่าน credential สำรอง deep ใช้ absolute path หรือ `storage` ใต้ working directory รองรับ symlink ที่ root ไป shared storage ตรวจแต่ละส่วนด้วย lstat ไม่ตาม symlink ภายใน ไม่อ่านเนื้อหา ไม่เปลี่ยนไฟล์ ไม่เรียกแอป Redis งานเบื้องหลังหรือ migration ไม่มีโหมดซ่อม ระบบไฟล์อาจบันทึก access time เอง ห้ามรันบน tree ที่บุคคลไม่น่าเชื่อถือสลับ directory ระหว่างตรวจได้ เพราะการตรวจ path และเปิด directory แยกกัน

## ความหมายของผล

| ID | สิ่งที่ตรวจและการตีความ |
| --- | --- |
| D01 | จำนวนบัญชี โปรแกรม โครงการ สมาชิก ไฟล์ เอกสารแนบ รายงาน session แยกการเพิกถอน หมุนและหมดอายุ งาน idempotency การแจ้งเตือน ผู้รับ และ audit ตามที่อ่านได้ |
| D02 | บัญชี deleted รอ purge ถึงกำหนด หรือสถานะกับเวลาไม่ตรงกัน เทียบเวลาระดับไมโครวินาทีเหมือน worker บัญชีที่ deleted_at อยู่หลัง purge_after ไม่นับเป็น eligible หรือ waiting deletedBy อาจกลายเป็น null ได้ |
| D03 | ตรวจไฟล์ข้ามเจ้าของ รวมอดีต co-owner นับไฟล์ครั้งเดียวแม้มีหลายรายงาน active ที่ถึงเวลา purge เป็น HIGH ที่รอกำหนดเป็น MEDIUM ส่วน deleting เป็น HIGH เพราะ worker ทำต่อได้ deleted ที่ยังมีรายงานเป็น HIGH จาก Cascade ถ้าไม่มีรายงานให้นับเป็น historicalMetadata โดยไม่เพิ่ม finding |
| D04 | ความเสี่ยง Cascade ผ่านผู้ส่งรายงานและผ่านไฟล์ แยกสถานะรายงานและไฟล์ รายงานเดียวอาจเสี่ยงสองทาง D03 นับไฟล์ ส่วน D04 นับรายงาน จึงห้ามบวกสองจำนวนนี้เป็นยอดความเสียหาย |
| D05 | ดูงานที่รับแล้ว งานรอลองใหม่ งานพักระหว่างเก็บบัญชี งานที่ต้องตรวจด้วยคน และรายการเก่าที่ไม่มีหลักฐานรับงาน |
| D06 | deep ตรวจไฟล์ active และแนบ แยก ENOENT สิทธิ์ path ผิด symlink directory และ I/O ดูหลักฐานรายโฟลเดอร์ที่ metrics.directories |
| D07 | deep ข้ามโฟลเดอร์ที่ยืนยันไม่ได้ ดู metrics.directories เทียบ documents, attachments, reports กับ path ทุกสถานะทั้งสองตาราง รวม path เก่าและสำเนา ตัด prefix storage และปรับ slash ไม่รวม tmp พักไฟล์ที่ birthtime, ctime หรือ mtime ยังไม่ครบ 24 ชั่วโมงเพื่อเผื่อ upload ตัวอย่างเป็น SHA-256 ของ path สัมพัทธ์ 24 หลักแรก ต้องตรวจซ้ำกับประวัติและ backup ก่อนพิจารณา cleanup ทุกครั้ง |
| D08 | ขนาดศูนย์ ขนาดแนบผิดปกติ path ซ้ำ metadata ผิด และขนาดจริงต่างใน deep migration 20260718152000 เพิ่มค่าเริ่มต้น 0 จึงสรุปว่าไฟล์ว่างไม่ได้ |
| D09 | ตรวจขนาดคลุมเครือ ความครบถ้วนของ metadata และหลักฐานดิสก์ ส่วนต่างยอดและความเสี่ยงคืนยอดเก็บเป็นข้อมูลย้อนหลังเท่านั้น ไม่เพิ่ม findingCount หรือ severity |
| D10 | ตรวจไฟล์หลักหาย ไม่ active โครงการหรือผู้ส่งไม่ตรง และใช้ไฟล์ร่วม การส่งโดย co-owner ทำได้ |
| D11 | ตรวจหลักฐานการ review ตามสถานะ ไม่บังคับ adminNote ผู้ตรวจเดิมอาจถูกลบแล้ว |
| D12 | แยกประวัติ archive ออกจากรายการสร้างหลัง deletedAt ตรวจเจ้าของ สมาชิก flag และโปรแกรมที่หายหรือปิด โปรแกรมเป็น nullable ให้ตรวจบริบทก่อน |
| D13 | ตรวจ lease งานค้าง งาน failed ตามชนิด และเงื่อนไข replay ของ completed รวมถึงหลักฐาน resource โดยตรวจโครงสร้างใน MySQL ไม่ดึง response body และไม่ replay |
| D14 | metrics.counters เก็บ ABS, DMR, SIP ตาม id ไม่ขึ้นกับ sample-limit ปี พ.ศ. เทียบกรุงเทพฯ currentNumber คือค่าที่เก็บ ระบบเพิ่มหนึ่งก่อนออกเลขแล้วหักหนึ่งโดยให้ขั้นต่ำ 1 ดังนั้น next ปกติเท่าค่าที่เก็บ หากเพิ่มเกิน INT จะเป็น null ตัวอย่างสงวนไว้สำหรับความผิดปกติ เช่น ชนิดที่ไม่รู้จัก ปีต่ำกว่า 2500 หรือเกินปีนี้ เก็บได้ 512 รายการที่รองรับ เกินแล้ว truncated เป็น true และ INCOMPLETE แต่ rows ยังนับทุกแถวที่อ่านได้ ช่องว่างไม่พิสูจน์เลขซ้ำ |
| D15 | ตรวจ resource ผู้รับ audience dedupe และผล review เทียบสถานะปัจจุบัน ความสัมพันธ์ SetNull หรือผู้รับถูกลบอาจเป็นประวัติปกติ |
| D16 | ค่า status, role, ประเภทรายงานและ event นอกชุดที่รองรับ รวมข้อความไทย เทียบตรงตัวโดยไม่แก้ข้อมูล |
| D17 | เวอร์ชัน isolation timezone ประวัติ migration ที่สำเร็จ ขาด เกิน ล้มเหลว ค้าง และ rollback รวมผลการอ่าน projection จริง ชื่อที่ตรงไม่ยืนยัน schema หรือ checksum ทั้งหมด |

## วิธีอ่านผลที่ต้องตรวจสอบร่วมกัน

### D05 การลบและการกู้ต่อ

ฐานข้อมูลจำแนกค่าใน deletion_last_error เป็นกลุ่มที่กำหนดไว้เท่านั้น ไม่ส่งข้อความผิดพลาดเก่าหรือพาธดิบออกมา การอ่านนี้ไม่เปลี่ยนสถานะงาน

| หลักฐานในแถว deleting | ความหมายของตัวนับ |
|---|---|
| V1:ADMITTED | admitted และ inProgress ถ้ายังไม่ครบ 5 นาที เมื่อครบหรือ updated_at ว่างเป็น stale และ eligibleForRetry |
| V1:RETRY | backoff ระหว่างรอหลังข้อผิดพลาดชั่วคราว เมื่อถึงนัดเป็น retryDue และ eligibleForRetry |
| V1:RETENTION | lifecycleDeferred เมื่อยังไม่ถึงนัดตรวจบัญชีหลัง soft delete ไม่ใช่ความเสียหาย เมื่อถึงนัดเป็น revalidationDue และ eligibleForRetry |
| REVIEW: ทุกเหตุผล | manualReviewRequired ระดับ HIGH ไม่รวมในงานอัตโนมัติ หากมีนัดค้างจะพบ retryMetadata ด้วย |
| ไม่มีหลักฐาน ค่ารุ่นเก่า หรือ marker ไม่รู้จัก | unverifiedAdmission ระดับ HIGH อาจมี unknownMarker หรือนัดเก่าถึงกำหนดใน retryDue แต่ไม่รวมใน eligibleForRetry |

workerSelectable นับแถวที่เข้าเงื่อนไขเลือกตามเวลาและไม่มี REVIEW รวมแถวเก่าที่อาจถูกเลือกเพียงเพื่อพักงาน ตัวเลขนี้และ eligibleForRetry ไม่ยืนยันสิทธิ์ลบ ต้องตรวจเงื่อนไขจริงอีกครั้ง เวลาอ้างอิงคือเวลาฐานข้อมูลขณะตรวจแต่ละหน้า ตรวจเวลาเครื่องแอปด้วยหากผลต่างกันใกล้ขอบเวลา

ตรวจ negativeAttempts, repeatedFailures, retryMetadata และ unexpectedRetry แยกกัน จำนวนครั้งเก่าบน deleted ที่ไม่มีนัดหรือ marker ค้างยังถูกต้องได้ การตั้ง sample limit เป็นศูนย์ไม่ลบผลรวมและไม่ลดระดับความรุนแรง

ก่อนสลับหรือย้อนรุ่นให้ตรวจงานเก่า แยกการรอ purgeAfter ออกจาก REVIEW และหยุด worker กับ scheduler รุ่นที่ไม่เข้าใจสถานะใหม่ ห้ามแก้ marker เอง ดู [ขั้นตอนตรวจไฟล์ชั่วคราวและ hard link](file-deletion-integrity.md) เมื่อพบ nlink ผิดปกติ การหยุดกลางงานอาจเหลือหลายชื่อหรือไฟล์ไร้รายการแม้ D05 ไม่มีข้อผิดพลาด ตรวจ D06–D09 และหลักฐานการบันทึกร่วมกัน ยอดไม่ตรงอาจบล็อกไฟล์อื่นทั้งบัญชี ข้อมูลพาธร่วม ขนาดและยอดเก่ารวมถึง REVIEW เดิมไม่ถูกซ่อมอัตโนมัติ

### ความพร้อมของ storage และขอบเขตการตรวจ

ตรวจ `documents`, `attachments` และ `reports` แยกกันใน D06 ดูยอดอ้างอิงทั้งหมดและ active (expected, expectedActive) เทียบกับยอดที่พบ (matched, matchedActive) และ failures

- `confirmedMissing` หรือยอดรวม `missing` หมายถึง ENOENT ณ เวลาตรวจ เมื่อพบไฟล์ active อื่นในโฟลเดอร์เดียวกัน ยืนยัน device/inode เดิม และไม่มีข้อผิดพลาดในการตรวจไฟล์ เป็นเพียงเกณฑ์เพิ่มความเชื่อมั่น ไม่พิสูจน์ว่า mount ถูกชุดหรือไฟล์สูญหายถาวร
- `unconfirmedMissing` คือ ENOENT ที่หลักฐานยังไม่พอ ไฟล์ deleted หรือไฟล์ในอีกโฟลเดอร์ใช้ยืนยันแทนไม่ได้ หากโฟลเดอร์เปิดไม่ได้ตั้งแต่ต้น ให้ดูจำนวนที่คาดไว้กับ failures เพราะยังไม่ได้ตรวจทีละไฟล์ โฟลเดอร์ว่างที่ไม่มี active อ้างถึงไม่ทำให้การตรวจล้มเหลวเอง
- หากพบ UNVERIFIED ให้ตรวจ `findmnt -T storage/reports` หรือโฟลเดอร์ที่มีปัญหา ตรวจ volume ID กับแผน mount, symlink, สิทธิ์อ่าน และเวลาเปลี่ยน release แล้วรันซ้ำ ตรวจ D07 แยกด้วย เพราะการเดิน directory อาจล้มเหลวหลังอ่าน metadata ได้ ห้ามลบไฟล์จากผล orphan เพียงอย่างเดียว
- D08 แสดง `maxTrackedPaths`, `trackedPaths`, `capacityExceeded`, `duplicateDetectionComplete` และ `referenceCoverageComplete` เมื่อเกินเพดานหรืออ่านชุดอ้างอิงไม่ครบ ห้ามสรุปว่าไม่มีข้อมูลซ้ำและจะไม่จัดกลุ่ม orphan จากชุดนั้น ยอดซ้ำที่ยืนยันแล้วเป็นเพียงส่วนที่พบ แม้ quick ก็อาจคืน 2 ได้โดยไม่แตะ storage
- D09 แยก `logicalQuotaComplete` สำหรับการอ่านยอดบัญชีจากฐานข้อมูล กับ `physicalBytesComplete` สำหรับยอดตาม path ที่พบใน deep (null เมื่อ quick) หากข้อมูลกายภาพไม่ครบ จะไม่แสดงยอดกายภาพเป็นยอดสุดท้าย หากอ่านโควตาไม่ครบให้ดู partialTotals เท่านั้น

### โควตาและการคืนยอดในอดีต

ยอด logical รวม activeLogicalBytes กับ deletingLogicalBytes ตามผู้ฝากต่างจากพื้นที่จริงได้เมื่อ path ซ้ำ ไฟล์หาย หรือ metadata เดิมเป็นศูนย์ ค่า ambiguous ไม่ยืนยันว่าไฟล์ว่าง ห้าม reset โควตาจากผลต่างเพียงอย่างเดียว

- belowMetadata และ aboveMetadata เปรียบเทียบยอดบันทึกกับ logical ต่อบัญชี ยอด 100 เทียบ active 100 และ deleting 10 มีผลต่างแต่ยังรองรับการคืน 10
- แทนที่ releaseRisk เดิมด้วย `individualReleaseRisk` เมื่อยอดคืนสูงสุดต่อไฟล์ (รวมแนบครั้งเดียว) เกินยอดบันทึก และ `aggregateReleaseRisk` เมื่อยอดคืนบวกทั้งหมดเกินยอดบันทึก เช่น 60 สองไฟล์กับยอด 100 เสี่ยงเฉพาะกรณีรวม ตัวอย่างแสดง largestRelease และ outstanding รายบัญชี ส่วน largestReleaseBytes เป็นค่าสูงสุดทั้งระบบ และ outstandingReleaseBytes เป็นยอดรวม
- การคำนวณใช้ LATERAL บน MySQL 8.0.14 ขึ้นไป อ่านไฟล์ตาม userId และแนบตาม userFileId บัญชีใหญ่ยังมีต้นทุนสูงแม้ลด batch ส่วนการตรวจ JSON ต้องอ่านโครงสร้างในฐานข้อมูลตามขนาดจริง

ผลจำแนกรายบัญชีใน accountClassifications และ accountAssessments ของ D09 อธิบายไว้ใน [ความถูกต้องของโควตาและการ purge](storage-quota-and-user-purge-integrity.md) ค่าส่วนต่างที่แสดงไม่ใช่ยอดที่อนุมัติให้แก้ งาน deleting หรือ REVIEW ที่ค้างทำให้บัญชีต้องตรวจสอบเสมอแม้ยอดตรง และ deletingSizeMismatches แยกจากขนาดไม่ตรงของไฟล์ active

### การประเมิน replay

รายการ completed ที่ขาด request hash จะชน payload mismatch ภายใต้กติกาปัจจุบัน แม้เป็นประวัติเก่าที่ถูกต้องในขณะนั้น malformedRequestHash คือ hash ที่มีค่าแต่ไม่ใช่เลขฐานสิบหกตัวพิมพ์เล็ก 64 ตัว ซึ่งชน payload mismatch เสมอและแยกจาก legacyHashAbsent knownNonReplayable รวมทั้งสองกรณีนี้และกรณีขาด response status, body ไม่ใช่ object หรือพบ key storagePath/filePath ใน object หรือ array ซ้อนกันแม้ค่าเป็น null ส่วน recovery ระบุเงื่อนไขที่ต้องตรวจสอบการกู้คืน structurallyEligible หมายถึงโครงสร้างผ่านเท่านั้น ยังไม่ได้เทียบ hash กับคำขอจริงและ resource อาจหายได้ ดู replayUnknown เมื่อไม่รู้จักชนิดเอกสาร ห้ามลบ idempotency เก่าอัตโนมัติ

D09 ให้ตัวอย่าง metadata คลุมเครือหรือข้อมูลขาดหายมีลำดับสูงกว่าส่วนต่างยอดในอดีต ตัวอย่างย้อนหลังใช้ได้เฉพาะที่ว่างที่เหลือ เมื่อกำหนด `--sample-limit=0` ยังนับข้อค้นพบและเหตุครบโดยไม่แสดงตัวอย่าง ส่วนต่างยอดเพียงอย่างเดียวไม่เพิ่ม severity หรือเปลี่ยน exit code

D09 และ D13 นับ findingCount ต่อบัญชีและต่อรายการตามลำดับ เหตุใน metrics อาจซ้อนกันได้ samples ว่างไม่ได้ยืนยันว่าไม่มีเหตุ ห้ามปรับ counter อัตโนมัติ และห้ามใช้ผล INCOMPLETE สั่ง repair หรือ backfill

## ข้อจำกัดและการติดตาม

- Exit 0 ตรวจครบโดยไม่มีข้อที่ต้องติดตาม รวม INFO และ D06–D07 ที่ SKIPPED ใน quick ส่วน 1 ตรวจครบแต่มีข้อให้ตรวจต่อ และ 2 ใช้เมื่อ argument, credential, การเชื่อมต่อผิด หรือการตรวจไม่ครบ รวมการยกเลิก โดยมีลำดับเหนือ 1
- JSON schemaVersion 1 ระบุช่วงเวลา ISO UTC, summary นับจำนวน checks ตามสถานะและระดับสูงสุดของแต่ละ check ส่วน findingCount นับเหตุที่พบ หนึ่งรายการอาจมีหลายเหตุ metrics รวมข้อมูลประกอบ ตัวอย่างจำกัดต่อ check ขนาดไบต์และ BigInt เป็นสตริงฐานสิบ INCOMPLETE หรือ partial ห้ามตีความว่าผ่าน ถ้า mount หายให้ยืนยัน device, symlink และสิทธิ์กับผู้ดูแลแล้วรันใหม่
- batch-size 1–1000 (200), concurrency 1–8 (2), sample-limit 0–100 (10) ใช้ connection เดียว อ่านตาม id และ aggregate มีต้นทุนสแกนทั้งตารางแม้ quick โดยเฉพาะ audit กำหนด MySQL execution hint 15 วินาทีต่อคำสั่งหลัก socket timeout 30 วินาที ลด batch เมื่อโหลดสูง จำกัดกลุ่ม baseline 100 ต่อชุด ประวัติ migration 1,000 แถว ความลึก 32 และ digest 250,000 path เพราะไม่มี index ตาม path เมื่อเกินให้ถือผลส่วนที่เกี่ยวข้องไม่ครบ หยุดจัดกลุ่ม orphan เมื่อชุดอ้างอิงไม่ครบ
- ไม่มี snapshot transaction ร่วมกัน การอัปโหลด ลบ เปลี่ยนสถานะและ purge ระหว่างรันอาจทำให้ผลต่างกัน เปรียบเทียบก่อนและหลัง deploy ด้วย mode, mount, version และค่าตรวจเดียวกัน ตรวจ D17 และช่วงเวลาก่อนเทียบ metrics ตาม ID อย่าใช้ลำดับ samples เป็นหลักฐาน
- เมื่อพบ HIGH แจ้งผู้รับผิดชอบผ่านช่องทางจำกัดสิทธิ์ ตรวจ ID กับหลักฐานจากฐานอ่านอย่างเดียวและ backup ทวนลำดับเวลาของ worker ก่อนตัดสินใจแยกงาน ห้ามใช้รายงานสั่งแก้ข้อมูลอัตโนมัติ
- ยืนยันการอ่านอย่างเดียวด้วย grants และบันทึก query ที่มีอยู่ของบัญชีเฉพาะ ควรเห็นเฉพาะการเริ่ม session ของ driver, SHOW GRANTS และ SELECT ตรวจสถานะ mount อ่านอย่างเดียวและเทียบ snapshot ก่อนหลังเมื่อมี แยกการเขียนของแอปที่ทำงานพร้อมกัน หากไม่มีหลักฐานระดับระบบอย่าอ้างว่ายืนยันได้จาก readOnly ใน JSON เพียงอย่างเดียว
