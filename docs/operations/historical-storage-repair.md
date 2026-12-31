# การซ่อมประวัติพื้นที่จัดเก็บทีละบัญชี (PR8)

นโยบายที่อนุมัติคือ **A2_INDEPENDENT_COPIES** คิดขนาดจริงต่อรายการที่ยังใช้งานกับผู้อัปโหลดเดิม รวมไฟล์เก่าและรายการปกติทั้งหมด ห้ามยกเว้นหรือโยกยอดให้เจ้าของโครงการ การอนุมัตินโยบายและการทดสอบไม่ได้อนุญาตให้รันบน production ต้องอนุมัติการปฏิบัติงานแยกต่างหาก

แก้เฉพาะ primary ที่ active ขนาดบันทึกเป็นศูนย์ มีขนาดจริงบวกและผ่าน SHA-256 ตาม PR7 และแยก attachment เมื่อมี primary หนึ่งรายการกับ attachment หนึ่งรายการใช้ path เดียวกันในโครงการเดียวกัน มีเจ้าของโครงการสอดคล้องกัน ผู้อัปโหลดคนเดียวกันและ parent ถูกต้อง เก็บต้นฉบับและ parent ไว้เสมอ เช่น attachment ที่อ้างไฟล์ 15 แต่อยู่ใต้ 17 ต้องยังอยู่ใต้ 17 หลังคัดลอก ไม่แก้ไฟล์กำพร้า ข้อมูลผิดขนาดที่ไม่ใช่ศูนย์ การแชร์แบบอื่น ยอดเกินเพดานหรือรายการ BLOCKED การตรวจนี้ปฏิเสธทั้งแผนถ้ามีบัญชีถูกบล็อกหรือระบุผู้รับผิดชอบไม่ได้

## เตรียมระบบ

1. ใช้ Linux เครื่องเดียวกับพื้นที่จัดเก็บจริง ระบบไฟล์ local ที่รองรับ flock, hard link, fsync ไฟล์และไดเรกทอรี ห้ามใช้ NFS หรือ mount ที่สลับปลายทางได้ ใช้ Node 24.22.1, npm 11 และ Prisma client จากรุ่นเดียวกัน ตั้ง umask 077 ห้ามเปิด debug หรือ SQL tracing
2. ทำสำเนาฐานข้อมูล พื้นที่จัดเก็บและ journal ที่สอดคล้องกัน ณ จุดหยุดเขียนเดียวกัน ทดลอง restore บนระบบแยก ตรวจจำนวนแถว ยอด hash ไฟล์และการเปิดอ่าน เก็บหลักฐานและเลขอ้างอิงที่ไม่เป็นความลับ ธงยืนยันเป็นคำรับรองของผู้ปฏิบัติเท่านั้น โปรแกรมตรวจคุณภาพ backup เองไม่ได้
3. ปิดรับงานเขียนและรอคำขอค้างให้จบ หยุด PM2 ทุก instance ที่เขียนข้อมูล รวม upload, attachment, report, worker ลบไฟล์, purge, งานตามเวลา, import, sync, การเปลี่ยนสมาชิกหรือเจ้าของ และผู้เขียนไฟล์จากภายนอก ยืนยันว่าไม่มี writer หรือ failover ตลอดการตรวจ ซ่อม และกู้คืน เครื่องมือไม่สั่งการ service เอง
4. ตั้ง STORAGE_REPAIR_ROOT เป็น absolute real path ของ storage ตรวจ mount และเจ้าของทุกองค์ประกอบ ห้าม symlink หรือไดเรกทอรีที่บุคคลอื่นเปลี่ยนได้ เตรียม documents, reports, attachments และ .a2 ภายใต้ root ล่วงหน้า ใช้ .a2 เพียงชุดเดียว ห้ามให้เว็บเข้าถึง กำหนด 0700 และเจ้าของตรงกับบัญชีรัน CLI บน filesystem เดียวกับ attachments ให้บัญชีนี้อ่านต้นฉบับและเขียนได้ที่ .a2 และ attachments เท่านั้น ไฟล์ใหม่ 0600 ต้องอ่านได้ด้วยบัญชีแอป ทดสอบสิทธิ์ก่อนเปิดบริการ เหลือพื้นที่อย่างน้อยจำนวนไบต์ที่จะคัดลอกบวก 64 MiB และเผื่อ inode กับ journal
5. เก็บ manifest และผลตรวจนอก web root และ storage ในพื้นที่ส่วนตัว directory 0700 ไฟล์ 0600 เจ้าของตรงกับบัญชีรัน CLI ห้ามนำเข้าระบบ log, Git หรือ chat เก็บ .a2 และ manifest ตลอดช่วงกู้คืนและตามระยะเก็บ audit ห้ามแก้ ลบ เปลี่ยนชื่อหรือสร้าง journal ทดแทน

### ยืนยันบัญชีระบบที่ใช้เปิดไฟล์

ปลายทางที่เผยแพร่ด้วย hard link ใช้ inode, เจ้าของและสิทธิ์เดียวกับ stage ใหม่ ถ้า root สร้างไฟล์ 0600 ตัว CLI อาจตรวจ hash ผ่าน แต่บริการที่ใช้บัญชีอื่นจะดาวน์โหลดไม่ได้ ทั้ง verify, apply, status และ resume จึงต้องใช้ UID จริงและ UID ที่มีผลขณะรันตรงกับ STORAGE_REPAIR_APP_UID และไม่เป็น root ค่า UID ต้องเป็นเลขฐานสิบ 1 ถึง 4294967294 ไม่มีเครื่องหมาย ช่องว่าง หรือศูนย์นำหน้า

1. ก่อนหยุดระบบ ตรวจ unit และ override ด้วย `systemctl cat grant-online.service` และ `systemctl show grant-online.service -p User -p MainPID` เทียบกับ [การติดตั้ง](../../deploy/README.md) สำหรับ PM2 ใช้ `pm2 describe <ชื่อแอป>` ในบัญชีผู้ดูแล instance นั้น หา PID ของ worker จริงทุกตัว แล้วตรวจ `ps -o ruid,euid,user,args -p <PID>` ในพื้นที่ส่วนตัว ไม่ใช้ PID ของ daemon แทนแอป ตรวจ working directory และ mount เดียวกัน หากแต่ละ worker ใช้ UID ต่างกันให้หยุด
2. ใช้ `id -u grant-online` โดยแทนชื่อด้วยบัญชีที่ตรวจพบจริง บันทึกตัวเลขไว้ก่อน maintenance ค่านี้เป็นคำยืนยันของผู้ปฏิบัติงาน CLI ไม่ต้องติดต่อ PM2 และพิสูจน์ไม่ได้ว่าการเปิดบริการภายหลังจะใช้ UID เดิม จึงต้องทวนการตั้งค่าก่อนเปิดบริการ รวมกลุ่มเสริม ACL และข้อจำกัดของ service
3. เปิด session ของบัญชีบริการที่ได้รับอนุญาตโดยตรงใน release ที่ตรวจแล้ว กำหนดค่าตัวอย่างต่อไปนี้โดยแทน 1234 ด้วย UID ที่บันทึกไว้ ห้ามกำหนดค่าจาก UID ปัจจุบันของ shell โดยไม่ได้ตรวจบัญชีบริการ

```bash
export STORAGE_REPAIR_APP_UID=1234
test "$(id -ru)" = "$STORAGE_REPAIR_APP_UID" && test "$(id -u)" = "$STORAGE_REPAIR_APP_UID" || exit 1
umask 077
# สร้างเฉพาะเมื่อเตรียมครั้งแรก หากมีอยู่แล้วให้ตรวจเจ้าของและสิทธิ์ก่อนใช้
mkdir -m 0700 -- "${STORAGE_REPAIR_ROOT:?}/.a2" "${PRIVATE_REPORT_DIR:?}"
namei -l -- "${STORAGE_REPAIR_ROOT}/attachments"
test -x "${STORAGE_REPAIR_ROOT}/attachments" && test -w "${STORAGE_REPAIR_ROOT}/attachments" || exit 1
head -c 1 -- "${KNOWN_READABLE_TEST_FILE:?}" >/dev/null || exit 1
```

สร้าง manifest ภายใน PRIVATE_REPORT_DIR ด้วยบัญชีนี้ ตรวจด้วย `stat -c '%u %a %h' -- "$MANIFEST"` ให้ตรง UID, 600 และหนึ่ง link ตรวจการเปิดไฟล์ทดสอบด้วยบัญชีบริการตลอดเส้นทาง และทดสอบดาวน์โหลดในระบบ restore ห้าม chmod/chown ทั้งต้นไม้หรือเปิดสิทธิ์สาธารณะเพราะจะกระทบไฟล์ของผู้ใช้อื่น ห้ามปรับสิทธิ์ต้นฉบับเพื่อข้ามการตรวจ

### สิทธิ์ MySQL 8

ส่งค่าลับผ่านสภาพแวดล้อมที่ควบคุม ใช้ endpoint ของ primary โดยตรงและช่องทางที่ปลอดภัย ห้ามใช้ replica, proxy สลับเครื่องหรือบัญชี root ตรวจ @@server_uuid, schema และ storage mount กับทะเบียนระบบที่อนุมัติด้วยคนก่อนสร้างหลักฐาน ใช้ InnoDB และ innodb_flush_log_at_trx_commit=1 ตรวจ durability ของระบบสำรองและ binlog ตามนโยบายองค์กร

- DIAGNOSTICS_DATABASE_URL ใช้บัญชีที่มีเพียง USAGE และ SELECT นอกจาก User, Project, UserFile และ AttachmentFile ที่ PR7 ใช้แล้ว PR8 ต้องอ่าน ProjectCoOwner และ ProjectReport เพื่อตรวจความสัมพันธ์ รวมถึง audit_logs สำหรับ status และการตรวจงานที่เสร็จแล้ว ห้ามเพิ่มสิทธิ์เขียนให้ reader
- STORAGE_REPAIR_DATABASE_URL ใช้ชื่อบัญชีแยกที่ host, port, schema เดียวกัน ให้สิทธิ์ตรงตามตารางเท่านั้น ไม่มี role, GRANT OPTION หรือ wildcard เครื่องมือตรวจ SHOW GRANTS และเปรียบเทียบ server UUID กับ database ซ้ำ ไม่ใช้ DATABASE_URL แทน
- ทั้งสองค่าเป็น MySQL URL แบบไม่มี query string ห้ามส่งผ่าน argument

| ตาราง | สิทธิ์ writer |
|---|---|
| User | SELECT และ UPDATE(storage_used_bytes, updated_at) |
| UserFile | SELECT และ UPDATE(file_size, updated_at) |
| AttachmentFile | SELECT และ UPDATE(filePath, updated_at) |
| Project, ProjectCoOwner, ProjectReport | SELECT ทีละตาราง |
| audit_logs | SELECT, INSERT |

### ตรวจสิทธิ์โครงการก่อนซ่อม

PR7 อาจทบทวนแผนได้จากความเป็นผู้อัปโหลดเดิมและหลักฐานไฟล์ แต่ PR8 ตรวจเพิ่มว่าโครงการของไฟล์ที่ยังใช้งานอยู่ยังไม่ถูกเก็บถาวร และผู้อัปโหลดเป็นเจ้าของปัจจุบันหรือยังมีชื่อใน ProjectCoOwner พร้อมเปิด allowCoOwners หากโครงการหายหรือถูกเก็บถาวรจะหยุดด้วย PROJECT_UNAVAILABLE ถ้าพ้นสมาชิกหรือปิดสิทธิ์ร่วมจะหยุดด้วย PROJECT_MEMBERSHIP_REQUIRED ตั้งแต่ก่อนเริ่มงาน ไม่ข้ามไฟล์ ไม่ย้ายยอด และไม่เพิ่มสิทธิ์ให้สมาชิกอัตโนมัติ ต้องให้ผู้รับผิดชอบทบทวนกติกาก่อนดำเนินการต่อ

## สร้างและทบทวนหลักฐาน

ใช้แผนเต็มใหม่ทุกบัญชี คำสั่ง diagnostics ทั้งสามยังอ่านอย่างเดียว PR7 ยังคง HYPOTHETICAL, automaticRepairAllowed=false และ businessApprovalRequired=true ห้ามใช้ summary หรือ manifest ที่กรอง user-id ต้องเป็น JSON compact ต้นฉบับ ห้ามแก้ไขหรือจัดรูปแบบใหม่

```bash
umask 077
# กำหนด MANIFEST เป็นชื่อใหม่ในพื้นที่ส่วนตัว ห้ามเขียนทับแผนเดิม
set -C
npm run --silent diagnostics:storage-repair-plan -- --policy=A2 --output=manifest \
  --storage-root="${STORAGE_REPAIR_ROOT:?}" > "${MANIFEST:?}"
```

ตรวจ exit ตาม [คู่มือ PR7](historical-storage-repair-plan.md) รหัส 1 อาจหมายถึงมีข้อเสนอ ต้องตรวจ complete, coverage, blockingReasons, กลุ่ม path, parent, checksum, ยอดเดิม/ใหม่และพื้นที่คงเหลือ เปรียบเทียบ planDigest กับ summary เต็มที่สร้างแยกกัน อย่าดึง digest จากไฟล์มาอนุมัติอัตโนมัติ ตัวอย่างต่อไปนี้ใช้ Bash และบัญชีจำลอง 42

```bash
npm run --silent maintenance:storage-repair -- --help
# ใช้ session บัญชีบริการและ UID ที่ยืนยันไว้เดิมในทุกโหมด รวมถึงหลังเปิด session ใหม่
repair() { STORAGE_REPAIR_APP_UID="${STORAGE_REPAIR_APP_UID:?}" npm run --silent maintenance:storage-repair -- "$@"; }
target=(--user-id=42 --policy=A2)
review=("--manifest=${MANIFEST:?}" "--expected-plan-digest=${REVIEWED_SHA256:?}")
repair --mode=verify "${target[@]}" "${review[@]}"
```

verify อ่านอย่างเดียว เปรียบเทียบทุก field กับแผนที่สร้างใหม่ ยกเว้นเวลาสร้าง และคืน binding ให้ผู้ตรวจทบทวนแยกต่างหาก ค่า binding ผูก digest, ผู้ใช้, server UUID, schema, path จริงและ device/inode ของ directory, ข้อมูลความสัมพันธ์และเนื้อหาไฟล์ของบัญชี เก็บคู่ digest และ binding จากระบบที่ตรวจยืนยันแล้ว PR7 เดิมไม่มีตัวระบุระบบ จึงต้องยืนยันแหล่งกำเนิดก่อน verify โดยเฉพาะกรณี snapshot ที่เหมือนกัน ห้ามสร้าง binding ใหม่เพื่อข้ามความต่าง ค่า hash ไม่ใช่สิทธิ์สั่งซ่อม

binding และ journal รุ่น 2 ผูกกับ UID ที่ตรวจแล้วด้วย หากเปลี่ยนบัญชีหลัง verify ให้หยุดและตรวจใหม่ ห้ามนำงานของ UID อื่นมา resume หรือแปลง journal รุ่นเก่าเอง APP_UID_REQUIRED หมายถึงไม่ได้ตั้งค่า INVALID_APP_UID หมายถึงรูปแบบผิด ROOT_REPAIR_FORBIDDEN และ RUNTIME_UID_MISMATCH ต้องตรวจบัญชีที่รันคำสั่ง ห้ามแก้ด้วยการเปลี่ยนเจ้าของไฟล์

## สั่งซ่อมครั้งเดียว

```bash
approval=(--confirm-user-id=42 "--expected-binding=${REVIEWED_BINDING:?}"
  "--backup-reference=${RESTORE_RECORD:?}" --confirm-restored-backup --confirm-maintenance-window)
repair --mode=apply "${target[@]}" "${review[@]}" "${approval[@]}"
```

บันทึก operationId ทันที หากโปรเซสหายก่อนแสดงผล ให้ตรวจชื่อ UUID.json ใน .a2 และยืนยันบัญชีกับ journal ส่วนตัว ห้ามเดาจากเวลาเพียงอย่างเดียว

| Exit | การตัดสินใจ |
|---|---|
| 0 | อ่านผลตาม mode เฉพาะ VERIFIED หรือ ALREADY_APPLIED ระบุความสำเร็จของงาน เข้าตรวจซ้ำโดยอิสระ |
| 2 | argument, สิทธิ์, หลักฐาน, การเข้าถึง หรือการสร้าง journal ผิดพลาด ตรวจ journal ก่อนทำอะไรต่อ STALE_PLAN ก่อนเริ่มต้องออกแผนใหม่ |
| 3 | หยุด ตรวจหลักฐาน NEEDS_REVIEW รวม NOT_COMMITTED, COMMIT_INDETERMINATE หรือความขัดแย้ง ห้ามเริ่มงานใหม่ |
| 4 | COMMITTED_UNVERIFIED ฐานข้อมูลอาจอ้างไฟล์ใหม่อยู่แล้ว ห้ามย้อนหรือลบ |
| signal หรือไม่มีผล | ถือว่าขาดการยืนยันจนกว่าจะตรวจ recovery |

## ขอบเขตความสอดคล้องและการกู้คืน

ไม่มี atomic commit ร่วมระหว่าง MySQL กับ filesystem ใช้ /usr/bin/flock บน descriptor ของ root ตลอดงานเขียน ปลดเมื่อโปรเซสจบ งานที่ยังไม่ VERIFIED กันงานใหม่ทุกบัญชี การล็อกนี้ไม่บังคับโปรแกรมอื่น จึงต้องรักษาช่วงหยุดเขียนและ directory ที่ไว้ใจได้ตลอดเวลา

- PREPARED เก็บต้นทาง ปลายทาง UUID และ fingerprint ก่อนเริ่ม สร้าง UUID.json.prepared.tmp แบบ exclusive 0600 เขียนและ fsync ครบก่อนเผยแพร่เป็น UUID.json ด้วย link ที่ไม่ทับชื่อเดิม จากนั้น fsync directory ตรวจทั้งสองชื่อก่อนถอดชื่อชั่วคราวแล้ว fsync directory อีกครั้ง การเปลี่ยน phase ภายหลังเขียนไฟล์ชั่วคราวใหม่ fsync แล้ว rename ทับ journal ของงานเดิมและ fsync directory ก่อนแจ้งผล
- COPYING คัดลอกไปยัง stage แยก ตรวจ hash และ sync ก่อน link จาก stage แบบไม่ทับปลายทาง sync directory แล้ว unlink เฉพาะ stage ที่ยืนยัน inode ได้ หากตายระหว่างสอง link จะตรวจทั้งคู่ก่อนทำต่อ ไม่ลบต้นฉบับหรือสำเนาที่เผยแพร่แล้ว
- FILES_PUBLISHED ตรวจหลักฐานอีกครั้ง ยกเว้นสำเนาของงานนี้จากการนับ orphan และอนุญาตเฉพาะการเปลี่ยนกลุ่มอายุของ orphan ชุดเดิมเมื่อ fingerprint ตรงกัน
- DB_COMMITTING ใช้ transaction ธุรกิจเดียวแบบ REPEATABLE READ ล็อก User ทั้งชุดตาม primary key จากน้อยไปมาก ตามด้วย Project, ProjectCoOwner, UserFile, AttachmentFile, ProjectReport และ audit ใช้ current reads ครอบคลุมทั้งตารางสำหรับชุดข้อมูลขนาดเล็ก ตรวจ metadata ไฟล์แบบเบา คำนวณ BigInt จากแถวหลังแก้ ตรวจยอดและเขียน audit_logs action STORAGE_REPAIR_A2, request_id ตรง UUID ภายใน transaction เดียวกัน ไม่มี migration ห้ามล้าง audit ระหว่างงาน ไม่พึ่งการล็อกแถวเดิมเพื่อหยุด writer ภายนอก
- DB_COMMITTED ตรวจแถว ความสัมพันธ์ ยอดรวม สถานะ PR7 และ hash ต้นฉบับกับสำเนานอก transaction ก่อน VERIFIED หากผิดพลาดให้หยุด การตรวจหลัง commit ไม่ใช่ rollback

```bash
operation="--operation-id=${OPERATION_UUID:?}"
repair --mode=status "${target[@]}" "$operation"
# เมื่อผู้ปฏิบัติงานสอบทานหลักฐานและอนุมัติการกู้ต่อแล้วเท่านั้น
repair --mode=resume "${target[@]}" "$operation" "${review[@]}" "${approval[@]}"
```

### เมื่อการเขียน journal ขาดช่วง

- หากมีเพียง .tmp แม้ JSON จะครบ ให้เก็บไว้ตรวจสอบ ยังไม่มี operation จากไฟล์นั้น ห้ามเปลี่ยนชื่อหรือลบทิ้งเอง ต้องตรวจว่าไม่มี UUID.json และไม่มีงานค้างก่อนเริ่มใหม่ ชื่อไฟล์อย่างเดียวไม่ยืนยันเจ้าของ
- ถ้า UUID.json อยู่คู่ UUID.json.prepared.tmp จะอ่านได้เฉพาะ PREPARED ที่ตรวจ UUID, รุ่น, seal, UID, สิทธิ์ 0600, regular file และ inode เดียวกันครบสอง link พอดี verify และ status ไม่แก้ไขไฟล์ เฉพาะ resume ที่ยืนยันงานเดิมภายใต้ flock จึง sync และถอดชื่อชั่วคราวที่พิสูจน์ได้ ถ้าเหลือชื่อจริงเพียงชื่อเดียว resume จะ sync directory อีกครั้งก่อนทำต่อ
- INVALID_JOURNAL, UNSUPPORTED_JOURNAL_VERSION, JOURNAL_COLLISION หรือ stage ที่ไม่มี inode ยืนยัน ให้หยุดและเก็บหลักฐานทุกชื่อไว้ตรวจด้วยคน รวมถึงกรณี .json ว่าง เสีย มี symlink หรือ link เกิน ห้ามข้ามงานค้าง
- JOURNAL_SAVE_FAILED อาจเกิดแม้ link หรือ rename สำเร็จแล้ว ห้ามสรุปว่า phase เดิมยังถูกต้อง ตรวจ status, marker และไฟล์จริงก่อน resume หากสร้างครั้งแรกไม่สำเร็จอาจได้ exit 2 หากอยู่ระหว่างงานให้ดู exit 3 หรือ 4 และช่อง journal ควบคู่ failure เมื่อยืนยันการบันทึกไม่ได้ ห้ามถือว่าเสร็จจากชื่อไฟล์เพียงอย่างเดียว
- UNSAFE_PUBLISHED_FILE_OWNER, UNSAFE_PUBLISHED_FILE_MODE หรือ UNSAFE_PUBLISHED_FILE_TYPE ให้ตรวจเจ้าของ สิทธิ์ 0600 ชนิดไฟล์ และการเปิดอ่านผ่าน directory จริงก่อนทำต่อ การตรวจไม่ผ่านหลัง commit จะได้ COMMITTED_UNVERIFIED (exit 4) ให้คงไฟล์และแถวที่บันทึกไว้

status อ่าน journal และ marker เท่านั้น recordedPhase เป็นสถานะที่อ่านพบและ readability=NOT_CHECKED ไม่รับรองการเปิดไฟล์ในปัจจุบัน NOT_OBSERVED ไม่พิสูจน์ว่า rollback กรณี COMMIT ขาดการตอบกลับ ระบบเปิด connection ใหม่ รอล็อก User แล้วอ่าน marker แบบ locking read ตรวจสถานะจริง หากตรงก่อนซ่อมและไม่มี marker ให้หยุดที่ NOT_COMMITTED โดยไม่ retry เอง ถ้าพบ marker ตรงและแถวตรงหลังซ่อม จะตรวจผลและปิด journal โดยไม่แก้ซ้ำ หาก timeout, ข้อมูลไม่ตรง, inode เปลี่ยน, มีไฟล์ขัดแย้งหรือเชื่อมต่อไม่ได้ ให้คง maintenance window และส่งต่อผู้รับผิดชอบฐานข้อมูลกับ storage ห้ามบังคับผ่าน ห้ามเปลี่ยนแผนกลางงาน resume ต้องใช้ manifest เดิมและ backup เดิม งาน VERIFIED ที่มี marker ตรงกันจะตรวจสำเนาซ้ำก่อนรายงาน ALREADY_APPLIED ตามประวัติ ไม่ยืนยันว่าหลังจากนั้นไม่มีการใช้งานใหม่

อย่า restore เฉพาะฐานข้อมูลเพราะอาจย้อน path และยอดโดยทิ้งสำเนาไว้ อย่า restore เฉพาะ storage เพราะแถวใหม่อาจชี้ไปยังไฟล์ที่ไม่มีแล้ว การย้อนอัตโนมัติเสี่ยงทำลายงานภายหลัง ต้องแยกอนุมัติการกู้ชุดข้อมูลที่สอดคล้องกัน ไม่มีการทำ compensating write ในคำสั่งนี้

## ลำดับเปิดใช้เมื่อได้รับอนุมัติในอนาคต

1. ซ้อมบนระบบ restore แยก ทดสอบ backup, rollback และหยุดโปรเซสทุกช่วงสำคัญ
2. เลือกบัญชีง่ายที่มี primary เก่าหนึ่งไฟล์และไม่แชร์ ตรวจและทำหนึ่งบัญชี ตรวจยอดกับ diagnostics:storage-inventory แยกจาก CLI ตรวจ audit แล้วหยุดให้คนทบทวน
3. ทำรายที่ไม่แชร์ทีละบัญชี สร้างแผนและทบทวนใหม่ทุกครั้ง หยุดทันทีเมื่อมีผลต่างที่อธิบายไม่ได้
4. ทำบัญชีแชร์ซับซ้อนสุดท้าย ตรวจทั้งสองสำเนา inode, link count, SHA-256 ต้นฉบับ และ parent เดิม
5. รัน diagnostics:integrity, diagnostics:storage-inventory และ diagnostics:storage-repair-plan แบบเต็ม เก็บหลักฐานสำหรับ PR9 เมื่อไม่มีงานค้าง ตรวจสิทธิ์อ่านไฟล์และยอดจริงเสร็จแล้ว ให้ผู้รับผิดชอบอนุมัติเปิด PM2 และ worker ตามลำดับของระบบ เฝ้าดูการอ่านและการคิดยอด ถอนสิทธิ์ writer เมื่อจบงาน
