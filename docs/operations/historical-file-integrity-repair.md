# คู่มือซ่อมความถูกต้องของไฟล์ย้อนหลัง PR8B

## ขอบเขตและการอนุมัติ

PR7 และคำสั่ง diagnostics:storage-repair-plan เก็บไว้ดูประวัติเท่านั้น PR8A ยกเลิกโควตารายบัญชีแล้ว PR8B ใช้ FILE_INTEGRITY_V1, schemaVersion 3, plannerVersion 3.0.0 และ journal v4 แทนขั้นตอนของ PR #25 ห้ามแปลงหรือใช้ manifest, digest, binding หรือ journal เก่าซ้ำ เพราะหลักฐานและขอบเขตการเขียนเปลี่ยนไป

- CORRECT_PRIMARY_METADATA แก้เฉพาะขนาดศูนย์ของไฟล์หลักที่ยังใช้งาน ตรวจไฟล์ปกติ ขนาดจริงบวก SHA-256 และความสัมพันธ์ครบ
- CREATE_INDEPENDENT_COPY แยกไฟล์แนบที่ใช้พาธร่วมกับไฟล์หลักแบบหนึ่งต่อหนึ่งในบัญชีและโครงการเดียวกัน เก็บต้นฉบับและ parent เดิมเสมอ แม้ parent คนละรายการกับต้นทาง
- หยุดตรวจเองเมื่อขนาดเดิมไม่เป็นศูนย์แต่ผิด ไฟล์ว่าง หาย ชนิดไม่รองรับ มี symlink หรือ hard link สถานะลบผิดปกติ หรือยืนยันสิทธิ์และการอ้างอิงไม่ได้ ห้ามลบ orphan แก้ขนาดแนบ ย้ายเจ้าของ หรือปรับยอดบัญชี

## สำรวจแบบอ่านอย่างเดียว

ใช้ Node 24.22.1 และ DIAGNOSTICS_DATABASE_URL ของบัญชี SELECT เท่านั้นในฐานเป้าหมาย กำหนดผ่านระบบจัดการความลับ แยกจากบัญชีแอปและ writer อ่าน User, Project, ProjectCoOwner, UserFile, AttachmentFile, ProjectReport และ audit_logs ใช้พาธจริงแบบ absolute เก็บผลนอกเว็บและ storage ในไดเรกทอรี 0700 ไฟล์ 0600 ชื่อใหม่ทุกครั้ง ห้ามส่งข้อมูลส่วนตัวเข้า log

```sh
umask 077
set -C
npm run --silent diagnostics:file-repair-plan -- --help
npm run --silent diagnostics:file-repair-plan -- --storage-root="$ROOT" --output=summary --batch-size=100 --concurrency=2
npm run --silent diagnostics:file-repair-plan -- --storage-root="$ROOT" --output=manifest > "$PRIVATE_MANIFEST"
```

ROOT คือ storage ที่มี documents, attachments และ reports ส่วน PRIVATE_MANIFEST คือชื่อไฟล์ใหม่ ใช้ --user-id=ID เพื่อสำรวจเท่านั้น ห้ามใช้ผลกรองอนุมัติ ตรวจ exit code ทุกครั้ง 0 หมายถึงไม่มีข้อสังเกตหรือแสดงวิธีใช้ 1 มีข้อเสนอ ข้อขัดข้อง หรือ orphan ให้ตรวจ 2 หลักฐานไม่ครบหรือคำสั่งผิดพลาด ให้หยุด ตรวจ complete, coverage, globalAccounts, globalReferences, blockedAccounts, blockingReasons, affectedAccounts, metadataCorrections, independentCopies, additionalCopyBytes และ orphanCandidates ตรวจ globalBlockingReasons ตามตารางด้านล่าง เก็บ planDigest จากการตรวจอิสระ ห้ามดึงค่าอนุมัติอัตโนมัติจากไฟล์ที่กำลังส่งเข้าเครื่องมือ

### แยกข้อขัดข้องทั้งระบบออกจากข้อขัดข้องรายบัญชี

| ผลตรวจ | การตัดสินใจ |
|---|---|
| INCOMPLETE (2) | ข้อมูลขาด ถูกตัด ตรวจซ้ำไม่ได้ หรือพบหลักฐานเปลี่ยนระหว่างอ่าน หยุดทุกบัญชี ไม่มี digest สำหรับอนุมัติ |
| BLOCKED (1) และ globalBlockingReasons มีรายการ | หยุดทุกบัญชี รวมถึงกรณีระบุเจ้าของไม่ได้ พาธร่วมข้ามบัญชี หรือยืนยันตัวตนไฟล์ไม่ได้ แม้จะเห็นข้อเสนอรายบัญชี |
| REVIEWABLE_FILE_INTEGRITY_PROPOSAL (1) และ globalBlockingReasons ว่าง | ตรวจและอนุมัติได้เฉพาะบัญชี active ที่ได้สถานะนี้และมีงานที่รองรับ แม้ blockedAccounts มากกว่าศูนย์ |
| BLOCKED (1) และ globalBlockingReasons ว่าง | พบปัญหาเฉพาะบัญชี เช่น ขนาดผิดหรือรอลบ แต่ไม่มีบัญชีที่เสนอซ่อมได้ ตรวจเองตาม blockingReasons |
| NO_CHANGE | ไม่มีงานให้อนุมัติ บัญชี inactive ที่ไม่มีรายการไฟล์ยังนับอยู่ในแผนและเลือกซ่อมไม่ได้ ถ้ามี orphan จะได้รหัส 1 |

ทุกครั้งที่อนุมัติยังต้องเทียบทั้งระบบ รวมบัญชีที่ติดขัดและไม่มีงาน หากหลักฐานเปลี่ยนให้สร้างแผนและขออนุมัติใหม่ ห้ามตัดบัญชีออกจาก manifest รุ่นก่อนหน้าที่ใช้ schema 2 หรือ journal v3 ใช้กับรุ่นนี้ไม่ได้ ให้หยุดตรวจงานเก่ากับผู้ดูแลและรักษาหลักฐานเดิมไว้

## เงื่อนไขก่อนใช้ maintenance

**production ปัจจุบันยังไม่พร้อม** PM2 และแอปรันด้วย root และ storage เป็น root:root ต้องแยกงานย้าย service UID ก่อน ห้ามข้ามการตรวจ UID การสำรวจด้านบนทำได้แยกต่างหาก

- ใช้ Linux ที่มี /usr/bin/flock บน filesystem ภายในเครื่องที่รองรับ hard link, fsync และ atomic rename ตั้ง STORAGE_REPAIR_APP_UID เป็นเลข UID บริการที่ไม่ใช่ root ตรงกับ real/effective UID และ STORAGE_REPAIR_ROOT เป็นพาธจริงเดียวกับ ROOT ใช้เฉพาะพื้นที่ที่เชื่อถือได้ ห้ามผู้ใช้อื่นเขียนหรือสลับ mount
- เตรียม .a2 ภายใต้ root แบบส่วนตัว 0700 เจ้าของ UID เดียวกัน อยู่นอกเส้นทางที่เว็บให้บริการและอยู่ filesystem เดียวกับ attachments ใช้ตำแหน่งเดิมเพื่อตรวจพบ journal เก่า หากพบรุ่นเดิมหรือไฟล์เสียให้หยุดตรวจเอง ห้ามล้างเพื่อเริ่มใหม่
- สำรองฐานข้อมูลและ storage พร้อมกัน ทดสอบกู้คืน บันทึกเลขอ้างอิง ปิดงานเขียนทั้งหมดรวม worker, purge และ upload ตลอดช่วงบำรุงรักษา ตรวจ server UUID, ชื่อฐาน, root, UID และ mount กับรายการระบบที่อนุมัติ ก่อนสร้างแผนเต็มใหม่
- ใช้ MySQL 8 ตั้งแต่ 8.0.22 ขึ้นไป บน primary ที่ใช้ InnoDB และ innodb_flush_log_at_trx_commit=1 ตรวจ SHOW GRANTS ของ STORAGE_REPAIR_DATABASE_URL ซึ่งต้องเป็นบัญชีเฉพาะที่ไม่ใช่ root บน host และฐานเดียวกับ reader ให้ SELECT รายตารางทั้งเจ็ดข้างต้น เพิ่มเฉพาะ UPDATE(file_size, updated_at) บน UserFile, UPDATE(filePath, updated_at) บน AttachmentFile และ INSERT บน audit_logs ห้าม UPDATE User หรือให้สิทธิ์อื่น
- ใน Repeatable Read ล็อกตามลำดับ User, Project, ProjectCoOwner, UserFile, AttachmentFile, ProjectReport ใช้ [FOR SHARE](https://dev.mysql.com/doc/refman/8.0/en/innodb-locking-reads.html) กับตารางอ่านเท่านั้น และ FOR UPDATE กับทั้งสองตารางไฟล์เพื่อกันการแก้ไขและรอ transaction ก่อนหน้า ตรวจ marker ด้วย locking read หลังได้ล็อกแล้ว การสแกนเต็มอาจบล็อกงานอื่น
- STORAGE_MIN_FREE_BYTES เป็นเลขจำนวนเต็มบวกฐานสิบไม่มีศูนย์นำหน้า ไม่เกิน safe integer ค่าเริ่มต้น 1073741824 ตรวจ statfs พื้นที่ staging ก่อนสร้างแต่ละไฟล์ เผื่อสำเนาที่ยังไม่เผยแพร่ ต้องเหลือพื้นที่สำหรับ journal และ audit แม้แก้เฉพาะ metadata

### พื้นที่สำหรับกู้คืนสำเนา

ใช้ทางเลือก B ตรวจพื้นที่เต็มขนาดของทุกสำเนาที่ยังไม่เผยแพร่ รวมไฟล์ staging ที่เขียนบางส่วนหรือเขียนครบแล้ว การเขียนซ้ำจากต้นไฟล์อาจจัดสรรบล็อกใหม่ เช่น sparse file หรือระบบ copy-on-write จึงไม่หักขนาดที่เห็นจากพื้นที่ที่ต้องเตรียม สำเนาที่เผยแพร่และยืนยันแล้วจะไม่ถูกนับซ้ำ

หากพบ INSUFFICIENT_SPACE ให้คง journal และ staging ทุกไฟล์ ตรวจพื้นที่ว่างบน mount ของ .a2 เพิ่มความจุหรือคืนพื้นที่จากข้อมูลอื่นที่ยืนยันว่าจัดการได้อย่างปลอดภัย รักษา STORAGE_MIN_FREE_BYTES เดิม แล้วใช้ status และ resume กับ operation เดิม ห้ามลบ staging หรือลดพื้นที่สำรอง หาก inode สิทธิ์ จำนวนลิงก์ หรือขนาดผิดเงื่อนไข ให้หยุดตรวจเอง

## ตรวจและทำทีละบัญชี

ตัวอย่าง Bash กำหนด ID, DIGEST และ BACKUP จากรายการที่ตรวจรับแล้ว ใช้ BINDING จากผล verify ที่ได้รับอนุมัติแยกต่างหาก และ OP จาก operationId หรือชื่อ journal ที่ตรวจแล้ว

```bash
tool=(npm run --silent maintenance:file-repair -- --policy=FILE_INTEGRITY_V1 --user-id="$ID")
plan=(--manifest="$PRIVATE_MANIFEST" --expected-plan-digest="$DIGEST")
"${tool[@]}" --mode=verify "${plan[@]}"
consent=(--expected-binding="$BINDING" --confirm-user-id="$ID" --backup-reference="$BACKUP" --confirm-restored-backup --confirm-maintenance-window)
"${tool[@]}" --mode=apply "${plan[@]}" "${consent[@]}"
"${tool[@]}" --mode=status --operation-id="$OP"
# เฉพาะการกู้คืนงานเดิม
"${tool[@]}" --mode=resume --operation-id="$OP" "${plan[@]}" "${consent[@]}"
```

verify อ่านซ้ำและผูก digest กับฐานข้อมูล สถานะรายการ UID ไดเรกทอรีและไฟล์จริง apply ล็อก root สร้าง journal และ staging ส่วนตัวก่อนเผยแพร่แบบไม่ทับไฟล์เดิม แล้วแก้ข้อมูลพร้อม audit ในธุรกรรมเดียว ตรวจ exit 0 ตามผลแต่ละโหมด (status อ่านหลักฐานเท่านั้น), 2 คำสั่งหรือเงื่อนไขไม่ผ่าน, 3 งานค้างต้องตรวจ, 4 พบการ commit แต่ยังยืนยันผลไม่ได้

หลัง VERIFIED ตรวจ marker และแผนใหม่ บัญชีที่ทำแล้วต้องเป็น NO_CHANGE ตรวจขนาด checksum inode จำนวนลิงก์ parent และรายงานเดิม เก็บหลักฐานส่วนตัวไว้ บัญชีอื่นและ orphan อาจยังอยู่ **สร้าง manifest เต็มใหม่ ตรวจ digest และ verify ใหม่ทุกบัญชี** ห้ามใช้วนซ้ำแบบอัตโนมัติ

## เมื่อหยุดกลางทาง

| สถานะ | วิธีรับมือ |
|---|---|
| PREPARED หรือ COPYING | ตรวจ staging และ journal ใช้ resume ด้วยหลักฐานเดิมเมื่อยืนยันตัวตนได้เท่านั้น |
| FILES_PUBLISHED | รักษาสำเนา ตรวจ checksum และ inode ก่อนให้ resume ทำต่อ |
| DB_COMMITTING หรือ COMMIT_INDETERMINATE | ห้ามสรุปจาก NOT_OBSERVED ให้ resume เปิด connection ใหม่ รอล็อกที่ขัดกัน แล้วตรวจ marker และแถวจริง |
| DB_COMMITTED หรือ COMMITTED_UNVERIFIED | ตรวจสิทธิ์อ่านและแถวหลังทำ หาก marker ตรงให้ตรวจผลซ้ำ ห้ามเขียนซ้ำ |
| NEEDS_REVIEW, timeout, หลักฐานขัดกัน หรือ fsync ล้มเหลว | คง maintenance และหลักฐานทั้งหมด ตรวจโดยผู้ดูแลก่อนตัดสินใจ |
| VERIFIED | บันทึกว่าเคยตรวจผ่าน ใช้ resume เพื่อตรวจผลปัจจุบันเท่านั้น ไม่มีการเขียนธุรกิจซ้ำ |

เมื่อ resume งาน VERIFIED ระบบตรวจ marker ให้ตรงกับงานและฐานข้อมูล ตรวจแถวที่แก้ ต้นทาง parent เดิม โครงการ รายงาน และการอ้างพาธซ้ำทั้งก่อนและหลังตรวจไฟล์ ตรวจขนาด inode จำนวนลิงก์ และ SHA-256 ของต้นฉบับและสำเนาอีกครั้ง การซ่อมบัญชีอื่นหรืออัปโหลดไฟล์ที่ไม่เกี่ยวข้องภายหลังไม่ทำให้ผลเดิมผิดโดยลำพัง

ALREADY_APPLIED ยืนยันผลที่ตรวจได้ในขณะนั้น หากยืนยัน commit ได้แต่สภาพปัจจุบันผิดไป จะคืน COMMITTED_UNVERIFIED (4) และคง journal เดิมเป็น VERIFIED ให้ตรวจประวัติการเปลี่ยนแปลงภายหลัง ห้ามใช้ผลนี้สรุปว่า rollback หรือสั่งซ่อมซ้ำ หาก marker หายหรือขัดกันให้หยุด (2) และตรวจหลักฐานเอง

ฐานข้อมูลกับดิสก์ rollback พร้อมกันไม่ได้ ห้ามลบไฟล์ที่เผยแพร่แม้ client ขาดการตอบรับ หากพิสูจน์สถานะไม่ได้ให้หยุดและวางแผนกู้คืนจากชุดสำรองที่ตรงกันภายใต้การอนุมัติใหม่
