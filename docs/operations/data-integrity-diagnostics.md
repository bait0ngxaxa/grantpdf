# PR0 ตรวจความสอดคล้องของข้อมูลแบบอ่านอย่างเดียว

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
| D02 | บัญชี deleted รอ purge ถึงกำหนด หรือสถานะกับเวลาไม่ตรงกัน deletedBy อาจกลายเป็น null ได้ |
| D03 | ผู้ฝากไฟล์ที่ถูกลบเป็นคนละคนกับเจ้าของโครงการ รวมอดีต co-owner ทุกสถานะ ให้ตรวจ eligible ที่ยังไม่ลบไฟล์ก่อน |
| D04 | ความเสี่ยง Cascade ผ่านผู้ส่งรายงานและผ่านไฟล์ แยกสถานะรายงานและไฟล์ รายงานเดียวอาจเสี่ยงสองทาง |
| D05 | deleting ระหว่างทำงาน รอ retry ถึงกำหนด หรือไม่มีนัดและไม่อัปเดตอย่างน้อย 5 นาที รวม updated_at ว่าง ล้มเหลวซ้ำตั้งแต่ 2 ครั้ง |
| D06 | deep ตรวจไฟล์ active และแนบ แยก ENOENT สิทธิ์ path ผิด symlink directory และ I/O หาก mount เปลี่ยนหรือยืนยันไฟล์ active ไม่ได้เลยเมื่อพบ ENOENT ให้ตรวจ volume ก่อนสรุป |
| D07 | deep เทียบ documents, attachments, reports กับ path ทุกสถานะทั้งสองตาราง รวม path เก่าและสำเนา ตัด prefix storage และปรับ slash ไม่รวม tmp พักไฟล์ที่ birthtime, ctime หรือ mtime ยังไม่ครบ 24 ชั่วโมงเพื่อเผื่อ upload ตัวอย่างเป็น SHA-256 ของ path สัมพัทธ์ 24 หลักแรก ต้องตรวจซ้ำกับประวัติและ backup ก่อนพิจารณา cleanup ทุกครั้ง |
| D08 | ขนาดศูนย์ ขนาดแนบผิดปกติ path ซ้ำ metadata ผิด และขนาดจริงต่างใน deep migration 20260718152000 เพิ่มค่าเริ่มต้น 0 จึงสรุปว่าไฟล์ว่างไม่ได้ |
| D09 | recordedBytes เทียบ logicalBytes ตามผู้ฝาก รวม primary และแนบแต่ละครั้งที่จองใน active และ deleting ตัด deleted หลัง release ตรวจเกิน 1 GiB และความเสี่ยงคืนโควตาไม่ได้ deep รวม observedDistinctReferencedBytes ตาม path ไม่ซ้ำที่พบทุกสถานะทั้งระบบ ไม่ใช่พื้นที่ดิสก์ทั้งหมดหรือยอดเรียกเก็บต่อคน path ร่วม ไฟล์หาย และข้อมูลเก่าต้องตรวจย้อนหลัง **ก่อน backfill** |
| D10 | ตรวจไฟล์หลักหาย ไม่ active โครงการหรือผู้ส่งไม่ตรง และใช้ไฟล์ร่วม การส่งโดย co-owner ทำได้ |
| D11 | ตรวจหลักฐานการ review ตามสถานะ ไม่บังคับ adminNote ผู้ตรวจเดิมอาจถูกลบแล้ว |
| D12 | แยกประวัติ archive ออกจากรายการสร้างหลัง deletedAt ตรวจเจ้าของ สมาชิก flag และโปรแกรมที่หายหรือปิด โปรแกรมเป็น nullable ให้ตรวจบริบทก่อน |
| D13 | lease หมดหรือไม่ครบ recovery งาน failed ตามชนิด response และ resource ของ completed รวม legacy ไม่เปิดเผย payload หรือ replay |
| D14 | ตัวอย่าง ABS, DMR, SIP ตามปี พ.ศ. กรุงเทพฯ next คือ currentNumber ก่อนการออกครั้งถัดไป ระบบเพิ่มแล้วใช้ค่าลบหนึ่ง ปีต่ำกว่า 2500 หรือเกินปีนี้ให้ทบทวน ช่องว่างและ counter ไม่พิสูจน์เลขซ้ำหรือเลขที่ออกจริง |
| D15 | ตรวจ resource ผู้รับ audience dedupe และผล review เทียบสถานะปัจจุบัน ความสัมพันธ์ SetNull หรือผู้รับถูกลบอาจเป็นประวัติปกติ |
| D16 | ค่า status, role, ประเภทรายงานและ event นอกชุดที่รองรับ รวมข้อความไทย เทียบตรงตัวโดยไม่แก้ข้อมูล |
| D17 | เวอร์ชัน isolation timezone ประวัติ migration ที่สำเร็จ ขาด เกิน ล้มเหลว ค้าง และ rollback รวมผลการอ่าน projection จริง ชื่อที่ตรงไม่ยืนยัน schema หรือ checksum ทั้งหมด |

## ข้อจำกัดและการติดตาม

- Exit 0 ตรวจครบโดยไม่มีข้อที่ต้องติดตาม รวม INFO และ D06–D07 ที่ SKIPPED ใน quick ส่วน 1 ตรวจครบแต่มีข้อให้ตรวจต่อ และ 2 ใช้เมื่อ argument, credential, การเชื่อมต่อผิด หรือการตรวจไม่ครบ รวมการยกเลิก โดยมีลำดับเหนือ 1
- JSON schemaVersion 1 ระบุช่วงเวลา ISO UTC, summary นับจำนวน checks ตามสถานะและระดับสูงสุดของแต่ละ check ส่วน findingCount นับเหตุที่พบ หนึ่งรายการอาจมีหลายเหตุ metrics รวมข้อมูลประกอบ ตัวอย่างจำกัดต่อ check ขนาดไบต์และ BigInt เป็นสตริงฐานสิบ INCOMPLETE หรือ partial ห้ามตีความว่าผ่าน ถ้า mount หายให้ยืนยัน device, symlink และสิทธิ์กับผู้ดูแลแล้วรันใหม่
- batch-size 1–1000 (200), concurrency 1–8 (2), sample-limit 0–100 (10) ใช้ connection เดียว อ่านตาม id และ aggregate มีต้นทุนสแกนทั้งตารางแม้ quick โดยเฉพาะ audit กำหนด MySQL execution hint 15 วินาทีต่อคำสั่งหลัก socket timeout 30 วินาที ลด batch เมื่อโหลดสูง จำกัดกลุ่ม baseline 100 ต่อชุด ประวัติ migration 1,000 แถว ความลึก 32 และ digest 250,000 path เพราะไม่มี index ตาม path เมื่อเกินให้ถือผลส่วนที่เกี่ยวข้องไม่ครบ หยุดจัดกลุ่ม orphan เมื่อชุดอ้างอิงไม่ครบ
- ไม่มี snapshot transaction ร่วมกัน การอัปโหลด ลบ เปลี่ยนสถานะและ purge ระหว่างรันอาจทำให้ผลต่างกัน เปรียบเทียบก่อนและหลัง deploy ด้วย mode, mount, version และค่าตรวจเดียวกัน ตรวจ D17 และช่วงเวลาก่อนเทียบ metrics ตาม ID อย่าใช้ลำดับ samples เป็นหลักฐาน
- เมื่อพบ HIGH แจ้งผู้รับผิดชอบผ่านช่องทางจำกัดสิทธิ์ ตรวจ ID กับหลักฐานจากฐานอ่านอย่างเดียวและ backup ทวนลำดับเวลาของ worker ก่อนตัดสินใจแยกงาน ห้ามใช้รายงานสั่งแก้ข้อมูลอัตโนมัติ
- ยืนยันการอ่านอย่างเดียวด้วย grants และบันทึก query ที่มีอยู่ของบัญชีเฉพาะ ควรเห็นเฉพาะการเริ่ม session ของ driver, SHOW GRANTS และ SELECT ตรวจสถานะ mount อ่านอย่างเดียวและเทียบ snapshot ก่อนหลังเมื่อมี แยกการเขียนของแอปที่ทำงานพร้อมกัน หากไม่มีหลักฐานระดับระบบอย่าอ้างว่ายืนยันได้จาก readOnly ใน JSON เพียงอย่างเดียว
