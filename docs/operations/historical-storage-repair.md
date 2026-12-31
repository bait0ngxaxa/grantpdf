# การซ่อมประวัติพื้นที่จัดเก็บทีละบัญชี (PR8)

นโยบายที่อนุมัติคือ **A2_INDEPENDENT_COPIES** คิดขนาดจริงต่อรายการที่ยังใช้งานกับผู้อัปโหลดเดิม รวมไฟล์เก่าและรายการปกติทั้งหมด ห้ามยกเว้นหรือโยกยอดให้เจ้าของโครงการ การอนุมัตินโยบายและการทดสอบไม่ได้อนุญาตให้รันบน production ต้องอนุมัติการปฏิบัติงานแยกต่างหาก

แก้เฉพาะ primary ที่ active ขนาดบันทึกเป็นศูนย์ มีขนาดจริงบวกและผ่าน SHA-256 ตาม PR7 และแยก attachment เมื่อมี primary หนึ่งรายการกับ attachment หนึ่งรายการใช้ path เดียวกันในโครงการเดียวกัน มีเจ้าของโครงการสอดคล้องกัน ผู้อัปโหลดคนเดียวกันและ parent ถูกต้อง เก็บต้นฉบับและ parent ไว้เสมอ เช่น attachment ที่อ้างไฟล์ 15 แต่อยู่ใต้ 17 ต้องยังอยู่ใต้ 17 หลังคัดลอก ไม่แก้ไฟล์กำพร้า ข้อมูลผิดขนาดที่ไม่ใช่ศูนย์ การแชร์แบบอื่น ยอดเกินเพดานหรือรายการ BLOCKED การตรวจนี้ปฏิเสธทั้งแผนถ้ามีบัญชีถูกบล็อกหรือระบุผู้รับผิดชอบไม่ได้

## เตรียมระบบ

1. ใช้ Linux เครื่องเดียวกับพื้นที่จัดเก็บจริง ระบบไฟล์ local ที่รองรับ flock, hard link, fsync ไฟล์และไดเรกทอรี ห้ามใช้ NFS หรือ mount ที่สลับปลายทางได้ ใช้ Node 24.22.1, npm 11 และ Prisma client จากรุ่นเดียวกัน ตั้ง umask 077 ห้ามเปิด debug หรือ SQL tracing
2. ทำสำเนาฐานข้อมูล พื้นที่จัดเก็บและ journal ที่สอดคล้องกัน ณ จุดหยุดเขียนเดียวกัน ทดลอง restore บนระบบแยก ตรวจจำนวนแถว ยอด hash ไฟล์และการเปิดอ่าน เก็บหลักฐานและเลขอ้างอิงที่ไม่เป็นความลับ ธงยืนยันเป็นคำรับรองของผู้ปฏิบัติเท่านั้น โปรแกรมตรวจคุณภาพ backup เองไม่ได้
3. ปิดรับงานเขียนและรอคำขอค้างให้จบ หยุด PM2 ทุก instance ที่เขียนข้อมูล รวม upload, attachment, report, worker ลบไฟล์, purge, งานตามเวลา, import, sync, การเปลี่ยนสมาชิกหรือเจ้าของ และผู้เขียนไฟล์จากภายนอก ยืนยันว่าไม่มี writer หรือ failover ตลอดการตรวจ ซ่อม และกู้คืน เครื่องมือไม่สั่งการ service เอง
4. ตั้ง STORAGE_REPAIR_ROOT เป็น absolute real path ของ storage ตรวจ mount และเจ้าของทุกองค์ประกอบ ห้าม symlink หรือไดเรกทอรีที่บุคคลอื่นเปลี่ยนได้ เตรียม documents, reports, attachments และ .a2 ภายใต้ root ล่วงหน้า ใช้ .a2 เพียงชุดเดียว ห้ามให้เว็บเข้าถึง กำหนด 0700 และเจ้าของตรงกับบัญชีรัน CLI บน filesystem เดียวกับ attachments ให้บัญชีนี้อ่านต้นฉบับและเขียนได้ที่ .a2 และ attachments เท่านั้น ไฟล์ใหม่ 0600 ต้องอ่านได้ด้วยบัญชีแอป ทดสอบสิทธิ์ก่อนเปิดบริการ เหลือพื้นที่อย่างน้อยจำนวนไบต์ที่จะคัดลอกบวก 64 MiB และเผื่อ inode กับ journal
5. เก็บ manifest และผลตรวจนอก web root และ storage ในพื้นที่ส่วนตัว directory 0700 ไฟล์ 0600 เจ้าของตรงกับบัญชีรัน CLI ห้ามนำเข้าระบบ log, Git หรือ chat เก็บ .a2 และ manifest ตลอดช่วงกู้คืนและตามระยะเก็บ audit ห้ามแก้ ลบ เปลี่ยนชื่อหรือสร้าง journal ทดแทน

### สิทธิ์ MySQL 8

ส่งค่าลับผ่านสภาพแวดล้อมที่ควบคุม ใช้ endpoint ของ primary โดยตรงและช่องทางที่ปลอดภัย ห้ามใช้ replica, proxy สลับเครื่องหรือบัญชี root ตรวจ @@server_uuid, schema และ storage mount กับทะเบียนระบบที่อนุมัติด้วยคนก่อนสร้างหลักฐาน ใช้ InnoDB และ innodb_flush_log_at_trx_commit=1 ตรวจ durability ของระบบสำรองและ binlog ตามนโยบายองค์กร

- DIAGNOSTICS_DATABASE_URL ใช้บัญชี PR7 ที่มีเพียง USAGE และ SELECT รวมตารางด้านล่างและ audit_logs สำหรับ status
- STORAGE_REPAIR_DATABASE_URL ใช้ชื่อบัญชีแยกที่ host, port, schema เดียวกัน ให้สิทธิ์ตรงตามตารางเท่านั้น ไม่มี role, GRANT OPTION หรือ wildcard เครื่องมือตรวจ SHOW GRANTS และเปรียบเทียบ server UUID กับ database ซ้ำ ไม่ใช้ DATABASE_URL แทน
- ทั้งสองค่าเป็น MySQL URL แบบไม่มี query string ห้ามส่งผ่าน argument

| ตาราง | สิทธิ์ writer |
|---|---|
| User | SELECT และ UPDATE(storage_used_bytes, updated_at) |
| UserFile | SELECT และ UPDATE(file_size, updated_at) |
| AttachmentFile | SELECT และ UPDATE(filePath, updated_at) |
| Project, ProjectCoOwner, ProjectReport | SELECT ทีละตาราง |
| audit_logs | SELECT, INSERT |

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
repair() { npm run --silent maintenance:storage-repair -- "$@"; }
target=(--user-id=42 --policy=A2)
review=("--manifest=${MANIFEST:?}" "--expected-plan-digest=${REVIEWED_SHA256:?}")
repair --mode=verify "${target[@]}" "${review[@]}"
```

verify อ่านอย่างเดียว เปรียบเทียบทุก field กับแผนที่สร้างใหม่ ยกเว้นเวลาสร้าง และคืน binding ให้ผู้ตรวจทบทวนแยกต่างหาก ค่า binding ผูก digest, ผู้ใช้, server UUID, schema, path จริงและ device/inode ของ directory, ข้อมูลความสัมพันธ์และเนื้อหาไฟล์ของบัญชี เก็บคู่ digest และ binding จากระบบที่ตรวจยืนยันแล้ว PR7 เดิมไม่มีตัวระบุระบบ จึงต้องยืนยันแหล่งกำเนิดก่อน verify โดยเฉพาะกรณี snapshot ที่เหมือนกัน ห้ามสร้าง binding ใหม่เพื่อข้ามความต่าง ค่า hash ไม่ใช่สิทธิ์สั่งซ่อม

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

- PREPARED เก็บต้นทาง ปลายทาง UUID และ fingerprint ก่อนเริ่ม ใช้ไฟล์ชั่วคราว sync แล้ว rename และ sync directory ทุกครั้ง หากพบไฟล์จองว่าง journal เสีย หรือ stage ที่ยังไม่มี inode ยืนยัน ให้หยุดตรวจด้วยคน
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

status อ่าน journal และ marker เท่านั้น NOT_OBSERVED ไม่พิสูจน์ว่า rollback กรณี COMMIT ขาดการตอบกลับ ระบบเปิด connection ใหม่ รอล็อก User แล้วอ่าน marker แบบ locking read ตรวจสถานะจริง หากตรงก่อนซ่อมและไม่มี marker ให้หยุดที่ NOT_COMMITTED โดยไม่ retry เอง ถ้าพบ marker ตรงและแถวตรงหลังซ่อม จะตรวจผลและปิด journal โดยไม่แก้ซ้ำ หาก timeout, ข้อมูลไม่ตรง, inode เปลี่ยน, มีไฟล์ขัดแย้งหรือเชื่อมต่อไม่ได้ ให้คง maintenance window และส่งต่อผู้รับผิดชอบฐานข้อมูลกับ storage ห้ามบังคับผ่าน ห้ามเปลี่ยนแผนกลางงาน resume ต้องใช้ manifest เดิมและ backup เดิม งาน VERIFIED ที่มี marker ตรงกันจะรายงาน ALREADY_APPLIED ตามประวัติ ไม่ยืนยันว่าหลังจากนั้นไม่มีการใช้งานใหม่

อย่า restore เฉพาะฐานข้อมูลเพราะอาจย้อน path และยอดโดยทิ้งสำเนาไว้ อย่า restore เฉพาะ storage เพราะแถวใหม่อาจชี้ไปยังไฟล์ที่ไม่มีแล้ว การย้อนอัตโนมัติเสี่ยงทำลายงานภายหลัง ต้องแยกอนุมัติการกู้ชุดข้อมูลที่สอดคล้องกัน ไม่มีการทำ compensating write ในคำสั่งนี้

## ลำดับเปิดใช้เมื่อได้รับอนุมัติในอนาคต

1. ซ้อมบนระบบ restore แยก ทดสอบ backup, rollback และหยุดโปรเซสทุกช่วงสำคัญ
2. เลือกบัญชีง่ายที่มี primary เก่าหนึ่งไฟล์และไม่แชร์ ตรวจและทำหนึ่งบัญชี ตรวจยอดกับ diagnostics:storage-inventory แยกจาก CLI ตรวจ audit แล้วหยุดให้คนทบทวน
3. ทำรายที่ไม่แชร์ทีละบัญชี สร้างแผนและทบทวนใหม่ทุกครั้ง หยุดทันทีเมื่อมีผลต่างที่อธิบายไม่ได้
4. ทำบัญชีแชร์ซับซ้อนสุดท้าย ตรวจทั้งสองสำเนา inode, link count, SHA-256 ต้นฉบับ และ parent เดิม
5. รัน diagnostics:integrity, diagnostics:storage-inventory และ diagnostics:storage-repair-plan แบบเต็ม เก็บหลักฐานสำหรับ PR9 เมื่อไม่มีงานค้าง ตรวจสิทธิ์อ่านไฟล์และยอดจริงเสร็จแล้ว ให้ผู้รับผิดชอบอนุมัติเปิด PM2 และ worker ตามลำดับของระบบ เฝ้าดูการอ่านและการคิดยอด ถอนสิทธิ์ writer เมื่อจบงาน
