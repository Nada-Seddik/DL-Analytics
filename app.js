if (window.Chart) Chart.defaults.animation = false;

/* ---------------- STORAGE (kept only for compatibility) ----------------
   The dashboard now talks to its OWN server (FastAPI + MySQL) on the same
   address that served this page. No third-party database is used any more. */
let currentSession = null;
const API = '';   // same origin as the page

if (!window.storage) {
  window.storage = { async get(){ return null; }, async set(k, v){ return { key:k, value:v }; },
                     async delete(k){ return { key:k, deleted:false }; }, async list(p){ return { keys:[], prefix:p }; },
                     async refresh(){} };
}

/* Headers for every call to the server: the signed-in user's token. */
function supabaseHeaders(){
  const h = { 'Content-Type': 'application/json' };
  if(currentSession && currentSession.access_token) h.Authorization = 'Bearer ' + currentSession.access_token;
  return h;
}
async function apiError(resp, what){
  let detail = '';
  try{ const j = await resp.json(); detail = j.detail || ''; if(typeof detail !== 'string') detail = JSON.stringify(detail); }catch(_){}
  const e = new Error(what + ' failed (status ' + resp.status + ')' + (detail ? ' -- ' + detail : ''));
  e.status = resp.status; e.detail = detail;
  return e;
}
async function patientsInsert(rows){
  if(!rows.length) return [];
  await ensureFreshSession();
  const resp = await fetch(API + '/api/patients', { method:'POST', headers: supabaseHeaders(), body: JSON.stringify(rows) });
  if(!resp.ok) throw await apiError(resp, 'patients insert');
  return resp.json();
}
async function patientsUpdate(id, patch){
  await ensureFreshSession();
  const resp = await fetch(API + '/api/patients/' + Number(id), { method:'PATCH', headers: supabaseHeaders(), body: JSON.stringify(patch) });
  if(!resp.ok) throw await apiError(resp, 'patients update');
  return resp.json();
}
async function patientsDeleteById(id){
  await ensureFreshSession();
  const resp = await fetch(API + '/api/patients/' + Number(id), { method:'DELETE', headers: supabaseHeaders() });
  if(!resp.ok) throw await apiError(resp, 'patients delete');
}

/* Waits for a background job on the server (upload / delete all). */
async function pollJob(jobId, onMessage){
  while(true){
    await new Promise(r => setTimeout(r, 1200));
    await ensureFreshSession();
    const resp = await fetch(API + '/api/jobs/' + jobId, { headers: supabaseHeaders() });
    if(!resp.ok){
      if(resp.status >= 500 || resp.status === 0) continue;      // transient: keep waiting
      throw await apiError(resp, 'job status');
    }
    const j = await resp.json();
    if(onMessage && j.message) onMessage(j.message);
    if(j.status === 'done') return j;
    if(j.status === 'error'){ const e = new Error(j.error || 'The server reported an error.'); e.job = j; throw e; }
  }
}

/* ---------------- STATE ---------------- */
let patients = [];
let editingId = null;
let charts = {};
let currentRole = 'admin'; // set on login from the `profiles` table (see supabase_auth_migration.sql)

/* ---------------- I18N ---------------- */
let currentLang = localStorage.getItem('dashLang') || 'en';
const I18N = {
  en: {
    'ds-label':'Date range','ds-all':'All time','ds-30':'Last 30 days','ds-90':'Last 90 days','ds-365':'Last 12 months',
    'ds-count':'{n} of {total} records in range','ds-none':'No dated records','ds-hint':'Counted back from the latest exam date in the data',

    'sub-records':'Each point is one record (n = {n}). Records from the same day are spread across that day.',
    'sub-combo-rec':'Bars: systolic BP · Line: blood sugar — one entry per record (n = {n}; {both} have both readings)',
    'combo-r':' · correlation r = {r} across {k} records with both readings',
    'sub-avg-daily':'Daily average — {n} day(s) with a reading ({recs} records)',
    'sub-avg-monthly':'Monthly average — {n} month(s) with a reading ({recs} records)',
    'pt-n-records':'{n} record(s)',
    'lbl-sugar':'Blood sugar (mg/dL)','lbl-bp':'Systolic BP (mmHg)','lbl-sugar-short':'Sugar','lbl-bp-short':'BP',
    'n-readings':'{n} reading(s)',

    'sec-chol':'Cholesterol & BMI','h-chol-bmi':'Cholesterol by BMI category','h-chol-table':'Cholesterol summary by BMI category',
    'sub-chol-bmi':'Bars: average cholesterol · Line: % of readings at or above 200 mg/dL (n = {n})',
    'chol-r':' · BMI–cholesterol correlation r = {r} (n = {m})',
    'chol-small':' · categories with fewer than {k} readings are indicative only',
    'chol-none':'No cholesterol readings in the current view',
    'chol-excluded':'{n} cholesterol reading(s) not shown: BMI could not be determined.',
    'th-bmicat':'BMI category','th-n':'Readings','th-avg':'Average','th-median':'Median','th-ge200':'≥ 200 mg/dL','th-ge240':'≥ 240 mg/dL',
    'lbl-chol-avg':'Avg cholesterol (mg/dL)','lbl-chol-pct':'% at or above 200 mg/dL','lbl-chol-thr':'200 mg/dL',

        'h-sugar-line':'Blood sugar over time','h-bp-line':'Blood pressure over time',
    'h-combo':'Blood pressure vs blood sugar over time',
    'vitals-none':'No blood sugar or blood pressure readings in the current view',

    'del-title':'Confirm delete','del-pw-label':'Admin password','del-confirm':'Delete permanently',
    'del-msg-filtered':'Permanently delete the {n} record(s) matching the current filters? This cannot be undone.',
    'del-msg-all':'Permanently delete ALL {n} patient record(s) from the database? This cannot be undone.',
    'del-enter-pw':'Enter the admin password.','del-wrong-pw':'Incorrect admin password.','del-verifying':'Verifying…',
    'del-locked':'Too many incorrect passwords. Nothing was deleted.',
    'btn-delete-filtered':'🗑 Delete filtered records','btn-delete-all':'⚠ Delete ALL data',
    'pp-title':'Upload report','pp-file':'File','pp-sheet':'Sheet','pp-close':'Close',
    'pp-rows-in':'Rows in file','pp-rows-added':'Rows added','pp-rows-skipped':'Rows not added',
    'pp-sec-skipped':'Rows not added','pp-missing-name':'Missing full name',
    'pp-dup-file':'Duplicate within the file (same name + phone + exam date)',
    'pp-dup-saved':'Already saved (same name + phone + exam date)',
    'pp-outliers':'Clinically implausible value',
    'pp-sec-columns':'Column mapping','pp-layout':'Known file layout detected','pp-matched':'Columns recognised',
    'pp-ignored':'Columns ignored (not stored)','pp-dropped':'Source ID columns dropped',
    'pp-sec-clean':'Cleaning applied',
    'pp-l-missing':'{n} placeholder values (such as "-" or "N/A") treated as blank',
    'pp-l-hijri':'{n} Hijri {col} values converted to Gregorian',
    'pp-l-baddate':'{n} unreadable {col} values left blank',
    'pp-l-age':'{n} ages calculated from birth date',
    'pp-l-gender-fill':'{n} blank genders set to "{v}"',
    'pp-l-gender-unmapped':'Unrecognised gender values kept as typed: {v}',
    'pp-l-swap':'{n} rows had height and weight swapped and were corrected',
    'pp-l-bmi':'{n} BMI values calculated from height and weight',
    'pp-l-bmi-over':'{n} reported BMI values differed by more than 0.5 and were replaced by the calculated value',
    'pp-l-sentinel':'{n} placeholder phone numbers flagged (excluded from duplicate matching)',
    'pp-l-arabic':'{n} names/locations/practitioners had Arabic letter variants unified',
    'pp-l-city':'{n} locations split into city / neighborhood / venue',
    'pp-l-nothing':'No corrections were needed.',
    'pp-ignored-sheets':'Other sheets in this workbook were not imported: {v}',
    'pp-err-missing-cols':'This file cannot be imported: required column(s) not found — {cols}.\n\nColumns detected in the file: {present}\n\nAdd Height and Weight columns (or rename the existing ones) and upload again.',

    'search-label':'Search','search-ph':'Search by name, practitioner, location…',
    'gender-label':'Gender','city-label':'City','neighborhood-label':'Neighborhood',
    'site-label':'Testing site','practitioner-label':'Practitioner','bmi-label':'BMI category',
    'agegroup-label':'Age Group','skintype-label':'Skin type','children-label':'Children status',
    'filter1-label':'Filter 1','filter2-label':'Filter 2','filter3-label':'Filter 3','filter4-label':'Filter 4','filter-glu-label':'Blood sugar','filter-sys-label':'Systolic BP','filter-dia-label':'Diastolic BP','filter-chol-label':'Total cholesterol',
    'reset-filters':'Reset filters','live':'Live','all-opt':'All',
    'sec-overview':'Overview','sec-demo':'Demographics & body metrics','sec-vitals':'Vitals & screening volume',
    'sec-ops':'Operational — locations & practitioners','sec-records':'Patient records',
    'h-bmi':'BMI category','sub-bmi':'Share of all screened patients',
    'h-age':'Age group','sub-age':'Screenings by age bracket',
    'h-gender':'Gender split','sub-gender':'Male vs female patients',
    'h-volume':'Screening volume by month','sub-volume':'Total exams recorded — full dataset',
    'h-trend':'Average blood sugar & systolic BP by month','sub-trend':'Grouped by exam month — vitals subset only',
    'h-loc':'Top locations','sub-loc':'Where exams were performed',
    'h-prac':'Top practitioners','sub-prac':'Total screenings conducted',
    'reflects-filters':'Reflects active filters above',
    'th-examdate':'Exam date','th-fullname':'Full name','th-gender':'Gender','th-age':'Age','th-phone':'Phone',
    'th-height':'Height (cm)','th-weight':'Weight (kg)','th-bmi':'BMI','th-category':'Category',
    'th-sugar':'Blood sugar','th-bp':'Systolic BP','th-practitioner':'Practitioner','th-location':'Location',
    'th-email':'Email','th-nationalid':'ID','th-birthdate':'Birth date','th-city':'City','th-neighborhood':'Neighborhood',
    'th-marital':'Marital status','th-familysize':'Family size','th-workplace':'Workplace',
    'th-skindisease':'Skin disease','th-skintype':'Skin type','th-obesityactions':'Obesity actions taken',
    'th-obesitymeds':'Obesity medications','th-cholesterol':'Cholesterol','th-actions':'Actions',
    'modal-title-add':'Add patient record','modal-title-edit':'Edit patient record',
    'f-examdate':'Exam date','f-fullname':'Full name','f-gender':'Gender','f-age':'Age','f-phone':'Phone',
    'f-height':'Height (cm)','f-weight':'Weight (kg)','f-bmi':'BMI (optional — calculated from height & weight when both are entered)',
    'f-sugar':'Blood sugar (mg/dL)','f-bp':'Systolic BP','f-practitioner':'Practitioner name','f-location':'Location name',
    'f-email':'Email','f-nationalid':'ID','f-birthdate':'Birth date','f-city':'City','f-neighborhood':'Neighborhood',
    'f-marital':'Marital status','f-familysize':'Family size','f-workplace':'Workplace',
    'f-haschildren':'Has children','th-haschildren':'Has children','f-skindisease':'Skin disease','f-skintype':'Skin type','f-obesityactions':'Obesity actions taken',
    'f-obesitymeds':'Obesity medications','f-cholesterol':'Cholesterol',
    'btn-cancel':'Cancel','btn-save':'Save record',
    'login-email-ph':'you@clinic.com','login-password-ph':'Enter password','login-enter':'Enter dashboard →',
    'btn-settings':'⚙ Settings',
    'btn-upload':'⭱ Upload New Data','btn-export':'⭳ Export filtered data','btn-dedupe':'🧹 Remove Duplicates',
    'btn-refresh':'↺ Refresh data','btn-logout':'Log out',
    'empty-state':'No records match the active filters. Try widening your search or resetting filters.',
    'action-edit':'Edit','action-delete':'Delete',
    'kpi-total':'Total patients','kpi-avgage':'Average age','kpi-avgbmi':'Average BMI',
    'kpi-coverage':'Vitals data coverage','kpi-locprac':'Locations · Practitioners','kpi-locations':'Locations','kpi-practitioners':'Practitioners'
  },
  ar: {
    'ds-label':'النطاق الزمني','ds-all':'كل الفترة','ds-30':'آخر 30 يومًا','ds-90':'آخر 90 يومًا','ds-365':'آخر 12 شهرًا',
    'ds-count':'{n} من {total} سجل ضمن النطاق','ds-none':'لا توجد سجلات مؤرخة','ds-hint':'تُحسب رجوعًا من أحدث تاريخ فحص في البيانات',

    'sub-records':'كل نقطة تمثل سجلًا واحدًا (n = {n}). السجلات في اليوم نفسه موزعة على امتداد ذلك اليوم.',
    'sub-combo-rec':'الأعمدة: ضغط الدم الانقباضي · الخط: سكر الدم — عنصر لكل سجل (n = {n}؛ {both} لديها القراءتان)',
    'combo-r':' · معامل الارتباط r = {r} عبر {k} سجلًا لديها القراءتان',
    'sub-avg-daily':'المتوسط اليومي — {n} يومًا لديه قراءة ({recs} سجلًا)',
    'sub-avg-monthly':'المتوسط الشهري — {n} شهرًا لديه قراءة ({recs} سجلًا)',
    'pt-n-records':'{n} سجلًا',
    'lbl-sugar':'سكر الدم (مجم/دل)','lbl-bp':'الضغط الانقباضي (ملم زئبق)','lbl-sugar-short':'السكر','lbl-bp-short':'الضغط',
    'n-readings':'{n} قراءة',

    'sec-chol':'الكوليسترول ومؤشر كتلة الجسم','h-chol-bmi':'الكوليسترول حسب فئة كتلة الجسم','h-chol-table':'ملخص الكوليسترول حسب فئة كتلة الجسم',
    'sub-chol-bmi':'الأعمدة: متوسط الكوليسترول · الخط: نسبة القراءات ≥ 200 مجم/دل (n = {n})',
    'chol-r':' · معامل الارتباط بين كتلة الجسم والكوليسترول r = {r} (n = {m})',
    'chol-small':' · الفئات التي تقل قراءاتها عن {k} إرشادية فقط',
    'chol-none':'لا توجد قراءات كوليسترول في العرض الحالي',
    'chol-excluded':'{n} قراءة كوليسترول غير معروضة: تعذّر تحديد كتلة الجسم.',
    'th-bmicat':'فئة كتلة الجسم','th-n':'القراءات','th-avg':'المتوسط','th-median':'الوسيط','th-ge200':'≥ 200 مجم/دل','th-ge240':'≥ 240 مجم/دل',
    'lbl-chol-avg':'متوسط الكوليسترول (مجم/دل)','lbl-chol-pct':'نسبة ≥ 200 مجم/دل','lbl-chol-thr':'200 مجم/دل',

        'h-sugar-line':'سكر الدم عبر الزمن','h-bp-line':'ضغط الدم عبر الزمن',
    'h-combo':'ضغط الدم مقابل سكر الدم عبر الزمن',
    'vitals-none':'لا توجد قراءات لسكر الدم أو ضغط الدم في العرض الحالي',

    'del-title':'تأكيد الحذف','del-pw-label':'كلمة مرور المسؤول','del-confirm':'حذف نهائي',
    'del-msg-filtered':'حذف {n} سجل مطابق للفلاتر الحالية نهائيًا؟ لا يمكن التراجع عن هذا الإجراء.',
    'del-msg-all':'حذف جميع سجلات المرضى ({n}) من قاعدة البيانات نهائيًا؟ لا يمكن التراجع عن هذا الإجراء.',
    'del-enter-pw':'أدخل كلمة مرور المسؤول.','del-wrong-pw':'كلمة مرور المسؤول غير صحيحة.','del-verifying':'جارٍ التحقق…',
    'del-locked':'محاولات كثيرة بكلمة مرور خاطئة. لم يتم حذف أي شيء.',
    'btn-delete-filtered':'🗑 حذف السجلات المفلترة','btn-delete-all':'⚠ حذف جميع البيانات',
    'pp-title':'تقرير الرفع','pp-file':'الملف','pp-sheet':'الورقة','pp-close':'إغلاق',
    'pp-rows-in':'الصفوف في الملف','pp-rows-added':'الصفوف المضافة','pp-rows-skipped':'الصفوف غير المضافة',
    'pp-sec-skipped':'الصفوف غير المضافة','pp-missing-name':'الاسم الكامل مفقود',
    'pp-dup-file':'مكرر داخل الملف (نفس الاسم + الجوال + تاريخ الفحص)',
    'pp-dup-saved':'محفوظ مسبقًا (نفس الاسم + الجوال + تاريخ الفحص)',
    'pp-outliers':'قيمة غير منطقية سريريًا',
    'pp-sec-columns':'مطابقة الأعمدة','pp-layout':'تم التعرف على تنسيق ملف معروف','pp-matched':'الأعمدة المعروفة',
    'pp-ignored':'أعمدة تم تجاهلها (لا تُحفظ)','pp-dropped':'أعمدة المعرّف الأصلي المحذوفة',
    'pp-sec-clean':'التنظيف المُطبَّق',
    'pp-l-missing':'{n} قيمة بديلة (مثل "-" أو "N/A") عُوملت كقيمة فارغة',
    'pp-l-hijri':'{n} قيمة {col} هجرية تم تحويلها إلى ميلادية',
    'pp-l-baddate':'{n} قيمة {col} غير مقروءة تُركت فارغة',
    'pp-l-age':'{n} عمر حُسب من تاريخ الميلاد',
    'pp-l-gender-fill':'{n} نوع فارغ عُيّن إلى "{v}"',
    'pp-l-gender-unmapped':'قيم نوع غير معروفة أُبقيت كما هي: {v}',
    'pp-l-swap':'{n} صف كان الطول والوزن فيه مقلوبين وتم تصحيحهما',
    'pp-l-bmi':'{n} قيمة كتلة جسم حُسبت من الطول والوزن',
    'pp-l-bmi-over':'{n} قيمة كتلة جسم مُدخلة اختلفت بأكثر من 0.5 واستُبدلت بالقيمة المحسوبة',
    'pp-l-sentinel':'{n} رقم جوال بديل تم تمييزه (مستبعد من مطابقة التكرار)',
    'pp-l-arabic':'{n} اسم/موقع/ممارس تم توحيد صيغ الحروف العربية فيه',
    'pp-l-city':'{n} موقع قُسّم إلى مدينة / حي / مكان',
    'pp-l-nothing':'لم تكن هناك حاجة لأي تصحيحات.',
    'pp-ignored-sheets':'لم يتم استيراد الأوراق الأخرى في هذا الملف: {v}',
    'pp-err-missing-cols':'لا يمكن استيراد هذا الملف: الأعمدة المطلوبة غير موجودة — {cols}.\n\nالأعمدة الموجودة في الملف: {present}\n\nأضف عمودَي الطول والوزن (أو أعد تسمية الموجودَين) ثم أعد الرفع.',

    'search-label':'بحث','search-ph':'ابحث بالاسم، الممارس، الموقع…',
    'gender-label':'الجنس','city-label':'المدينة','neighborhood-label':'الحي',
    'site-label':'موقع الفحص','practitioner-label':'الممارس الصحي','bmi-label':'فئة كتلة الجسم',
    'agegroup-label':'الفئة العمرية','skintype-label':'نوع البشرة','children-label':'حالة الأطفال',
    'filter1-label':'فلتر 1','filter2-label':'فلتر 2','filter3-label':'فلتر 3','filter4-label':'فلتر 4','filter-glu-label':'سكر الدم','filter-sys-label':'الضغط الانقباضي','filter-dia-label':'الضغط الانبساطي','filter-chol-label':'الكوليسترول الكلي',
    'reset-filters':'إعادة ضبط الفلاتر','live':'مباشر','all-opt':'الكل',
    'sec-overview':'نظرة عامة','sec-demo':'التركيبة السكانية ومقاييس الجسم','sec-vitals':'العلامات الحيوية وحجم الفحوصات',
    'sec-ops':'العمليات — المواقع والممارسون','sec-records':'سجلات المرضى',
    'h-bmi':'فئة كتلة الجسم','sub-bmi':'نسبة جميع المرضى المفحوصين',
    'h-age':'الفئة العمرية','sub-age':'الفحوصات حسب الفئة العمرية',
    'h-gender':'توزيع الجنس','sub-gender':'المرضى الذكور مقابل الإناث',
    'h-volume':'حجم الفحوصات شهريًا','sub-volume':'إجمالي الفحوصات المسجلة — كامل البيانات',
    'h-trend':'متوسط سكر الدم وضغط الدم الانقباضي شهريًا','sub-trend':'مجمّعة حسب شهر الفحص — فقط العلامات الحيوية',
    'h-loc':'أكثر المواقع نشاطًا','sub-loc':'أين أُجريت الفحوصات',
    'h-prac':'أكثر الممارسين نشاطًا','sub-prac':'إجمالي الفحوصات التي أُجريت',
    'reflects-filters':'يعكس الفلاتر النشطة أعلاه',
    'th-examdate':'تاريخ الفحص','th-fullname':'الاسم الكامل','th-gender':'الجنس','th-age':'العمر','th-phone':'الهاتف',
    'th-height':'الطول (سم)','th-weight':'الوزن (كغ)','th-bmi':'كتلة الجسم','th-category':'الفئة',
    'th-sugar':'سكر الدم','th-bp':'ضغط الدم الانقباضي','th-practitioner':'الممارس','th-location':'الموقع',
    'th-email':'الإيميل','th-nationalid':'ID','th-birthdate':'تاريخ الميلاد','th-city':'المدينة','th-neighborhood':'الحي',
    'th-marital':'الحالة الاجتماعية','th-familysize':'عدد أفراد الأسرة','th-workplace':'مكان العمل',
    'th-skindisease':'مرض جلدي','th-skintype':'نوع البشرة','th-obesityactions':'اتخذت إجراءات لمكافحة السمنة',
    'th-obesitymeds':'أدوية علاج السمنة','th-cholesterol':'كوليسترول','th-actions':'إجراءات',
    'modal-title-add':'إضافة سجل مريض','modal-title-edit':'تعديل سجل مريض',
    'f-examdate':'تاريخ الفحص','f-fullname':'الاسم الكامل','f-gender':'الجنس','f-age':'العمر','f-phone':'الهاتف',
    'f-height':'الطول (سم)','f-weight':'الوزن (كغ)','f-bmi':'كتلة الجسم (اختياري — تُحسب من الطول والوزن عند إدخالهما)',
    'f-sugar':'سكر الدم (ملغ/دل)','f-bp':'ضغط الدم الانقباضي','f-practitioner':'اسم الممارس','f-location':'اسم الموقع',
    'f-email':'الإيميل','f-nationalid':'ID','f-birthdate':'تاريخ الميلاد','f-city':'المدينة','f-neighborhood':'الحي',
    'f-marital':'الحالة الاجتماعية','f-familysize':'عدد أفراد الأسرة','f-workplace':'مكان العمل',
    'f-haschildren':'لديه أطفال','th-haschildren':'لديه أطفال','f-skindisease':'مرض جلدي','f-skintype':'نوع البشرة','f-obesityactions':'اتخذت إجراءات لمكافحة السمنة',
    'f-obesitymeds':'أدوية علاج السمنة','f-cholesterol':'كوليسترول',
    'btn-cancel':'إلغاء','btn-save':'حفظ السجل',
    'login-email-ph':'you@clinic.com','login-password-ph':'أدخل كلمة المرور','login-enter':'← دخول لوحة التحكم',
    'btn-settings':'⚙ الإعدادات',
    'btn-upload':'⭱ رفع بيانات جديدة','btn-export':'⭳ تصدير البيانات المفلترة','btn-dedupe':'🧹 إزالة التكرارات',
    'btn-refresh':'↺ تحديث البيانات','btn-logout':'تسجيل الخروج',
    'empty-state':'لا توجد سجلات مطابقة للفلاتر النشطة. حاول توسيع بحثك أو إعادة ضبط الفلاتر.',
    'action-edit':'تعديل','action-delete':'حذف',
    'kpi-total':'إجمالي المرضى','kpi-avgage':'متوسط العمر','kpi-avgbmi':'متوسط كتلة الجسم',
    'kpi-coverage':'تغطية بيانات العلامات الحيوية','kpi-locprac':'المواقع · الممارسون','kpi-locations':'المواقع','kpi-practitioners':'الممارسون'
  },
  fr: {
    'search-label':'Recherche','search-ph':'Rechercher par nom, praticien, lieu…',
    'gender-label':'Sexe','city-label':'Ville','neighborhood-label':'Quartier',
    'site-label':'Site de test','practitioner-label':'Praticien','bmi-label':'Catégorie IMC',
    'agegroup-label':'Tranche d\'âge','skintype-label':'Type de peau','children-label':'Enfants',
    'filter1-label':'Filtre 1','filter2-label':'Filtre 2','filter3-label':'Filtre 3','filter4-label':'Filtre 4','filter-glu-label':'Glycémie','filter-sys-label':'Tension systolique','filter-dia-label':'Tension diastolique','filter-chol-label':'Cholestérol total',
    'reset-filters':'Réinitialiser les filtres','live':'En direct','all-opt':'Tous',
    'sec-overview':'Aperçu','sec-demo':'Démographie et mesures corporelles','sec-vitals':'Signes vitaux et volume de dépistage',
    'sec-ops':'Opérations — sites et praticiens','sec-records':'Dossiers des patients',
    'h-bmi':'Catégorie IMC','sub-bmi':'Part de tous les patients dépistés',
    'h-age':'Tranche d\'âge','sub-age':'Dépistages par tranche d\'âge',
    'h-gender':'Répartition par sexe','sub-gender':'Patients hommes vs femmes',
    'h-volume':'Volume de dépistage par mois','sub-volume':'Total des examens enregistrés — jeu de données complet',
    'h-trend':'Glycémie moyenne et TA systolique par mois','sub-trend':'Regroupé par mois d\'examen — sous-ensemble des signes vitaux uniquement',
    'h-loc':'Meilleurs sites','sub-loc':'Où les examens ont été réalisés',
    'h-prac':'Meilleurs praticiens','sub-prac':'Total des dépistages réalisés',
    'reflects-filters':'Reflète les filtres actifs ci-dessus',
    'th-examdate':'Date d\'examen','th-fullname':'Nom complet','th-gender':'Sexe','th-age':'Âge','th-phone':'Téléphone',
    'th-height':'Taille (cm)','th-weight':'Poids (kg)','th-bmi':'IMC','th-category':'Catégorie',
    'th-sugar':'Glycémie','th-bp':'TA systolique','th-practitioner':'Praticien','th-location':'Lieu',
    'th-email':'E-mail','th-nationalid':'ID','th-birthdate':'Date de naissance','th-city':'Ville','th-neighborhood':'Quartier',
    'th-marital':'État civil','th-familysize':'Taille de la famille','th-workplace':'Lieu de travail',
    'th-skindisease':'Maladie de peau','th-skintype':'Type de peau','th-obesityactions':'Actions contre l\'obésité prises',
    'th-obesitymeds':'Médicaments contre l\'obésité','th-cholesterol':'Cholestérol','th-actions':'Actions',
    'modal-title-add':'Ajouter un dossier patient','modal-title-edit':'Modifier le dossier patient',
    'f-examdate':'Date d\'examen','f-fullname':'Nom complet','f-gender':'Sexe','f-age':'Âge','f-phone':'Téléphone',
    'f-height':'Taille (cm)','f-weight':'Poids (kg)','f-bmi':'IMC (optionnel — calculé à partir de la taille et du poids)',
    'f-sugar':'Glycémie (mg/dL)','f-bp':'TA systolique','f-practitioner':'Nom du praticien','f-location':'Nom du lieu',
    'f-email':'E-mail','f-nationalid':'ID','f-birthdate':'Date de naissance','f-city':'Ville','f-neighborhood':'Quartier',
    'f-marital':'État civil','f-familysize':'Taille de la famille','f-workplace':'Lieu de travail',
    'f-haschildren':'A des enfants','th-haschildren':'A des enfants','f-skindisease':'Maladie de peau','f-skintype':'Type de peau','f-obesityactions':'Actions contre l\'obésité prises',
    'f-obesitymeds':'Médicaments contre l\'obésité','f-cholesterol':'Cholestérol',
    'btn-cancel':'Annuler','btn-save':'Enregistrer',
    'login-email-ph':'you@clinic.com','login-password-ph':'Entrez votre mot de passe','login-enter':'Accéder au tableau de bord →',
    'btn-settings':'⚙ Paramètres',
    'btn-upload':'⭱ Importer des données','btn-export':'⭳ Exporter les données filtrées','btn-dedupe':'🧹 Supprimer les doublons',
    'btn-refresh':'↺ Actualiser les données','btn-logout':'Déconnexion',
    'empty-state':'Aucun enregistrement ne correspond aux filtres actifs. Élargissez votre recherche ou réinitialisez les filtres.',
    'action-edit':'Modifier','action-delete':'Supprimer',
    'kpi-total':'Total des patients','kpi-avgage':'Âge moyen','kpi-avgbmi':'IMC moyen',
    'kpi-coverage':'Couverture des données vitales','kpi-locprac':'Sites · Praticiens','kpi-locations':'Sites','kpi-practitioners':'Praticiens'
  }
};
function t(key){ return (I18N[currentLang] && I18N[currentLang][key]) || I18N.en[key] || key; }
function applyLanguage(lang){
  currentLang = lang;
  localStorage.setItem('dashLang', lang);
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.getAttribute('data-i18n')); });
  document.querySelectorAll('[data-i18n-ph]').forEach(el => { el.setAttribute('placeholder', t(el.getAttribute('data-i18n-ph'))); });
  document.querySelectorAll('.opt-all').forEach(el => { el.textContent = t('all-opt'); });
  document.querySelectorAll('.lang-btn').forEach(el => { el.classList.toggle('active', el.dataset.lang === lang); });
  const modalTitle = document.getElementById('modalTitle');
  if(modalTitle) modalTitle.textContent = editingId ? t('modal-title-edit') : t('modal-title-add');
  if(typeof populateFilterOptions === 'function' && typeof renderFiltered === 'function' && currentSession){
    populateFilterOptions();
    renderFiltered();
  }
  updateLangToggleUI();
}

/* Language toggle button (sits in the topbar next to the theme toggle).
   Cycles EN -> AR -> EN, calls applyLanguage() so it actually updates the UI
   and persists the choice in localStorage (dashLang), same key already used
   above. */
function toggleLanguage(){
  const next = currentLang === 'ar' ? 'en' : 'ar';
  applyLanguage(next);
}

function updateLangToggleUI(){
  const label = document.getElementById('langToggleLabel');
  const btn = document.getElementById('langToggle');
  if(label) label.textContent = currentLang === 'ar' ? 'EN' : 'AR';
  if(btn) btn.title = currentLang === 'ar' ? 'Switch to English' : 'التبديل إلى العربية';
}

(function initLanguage(){
  // Apply whatever language was stored (or the 'en' default) so the topbar
  // toggle, document direction, and any data-i18n text reflect it as soon as
  // the page loads, instead of only taking effect after the button is clicked.
  applyLanguage(currentLang);
})();
/* ---------------- THEME (dark mode + fire-glow accents) ----------------
   Stored in localStorage (per browser/device) rather than window.storage,
   since it's a personal display preference and not dashboard data that
   should sync to every logged-in user. */
const THEME_STORAGE_KEY = 'diamond_theme_preference';

function applyTheme(theme){
  document.documentElement.setAttribute('data-theme', theme);
  const icon = document.getElementById('themeToggleIcon');
  if(icon) icon.textContent = theme === 'dark' ? '🔥' : '🌙';
  const btn = document.getElementById('themeToggle');
  if(btn) btn.title = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
}

function toggleTheme(){
  const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  const next = current === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try{ localStorage.setItem(THEME_STORAGE_KEY, next); }catch(e){ /* non-blocking */ }
}

(function initTheme(){
  let theme = 'light';
  try{ theme = localStorage.getItem(THEME_STORAGE_KEY) || 'light'; }catch(e){ /* default light */ }
  applyTheme(theme);
})();

const STORAGE_KEY = 'vitalcheck_patients_db';

/* SAMPLE_DATA (real-looking patient records) was removed: it shipped names and phone numbers in the public JS. */

/* ---------------- LOGIN ---------------- */
// Each access code maps to a role. 'admin' can add/import, export, and reset
// data. 'viewer' can only look at the dashboard — no export, no data import,
// no reset. Add more codes by adding another "code: role" line below.
/* ---------------- REAL AUTHENTICATION (Supabase Auth) ----------------
   Access codes are gone. Login now goes through Supabase's own GoTrue
   auth service (email + password), and each person's role (admin/viewer)
   is looked up from a `profiles` table keyed to their Supabase Auth user
   id -- see supabase_auth_migration.sql for the schema, the RLS policies
   that actually enforce admin-vs-viewer access server-side, and how to
   create/manage accounts. The access-code list that used to live here in
   plain JS (and therefore was readable by anyone who viewed the page
   source) has been removed entirely.

   currentSession holds { access_token, refresh_token, expires_at, email,
   role } for the signed-in user; it drives supabaseHeaders() above. It is
   kept in sessionStorage (cleared when the browser tab/window closes)
   rather than localStorage, so a signed-in session does not silently
   persist forever on a shared computer. */
const SESSION_STORAGE_KEY = 'diamond_session';

function saveSession(session){
  currentSession = session;
  try{ sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session)); }catch(e){ /* non-blocking */ }
}

function clearSession(){
  currentSession = null;
  try{ sessionStorage.removeItem(SESSION_STORAGE_KEY); }catch(e){ /* non-blocking */ }
}

/* Password-only sign-in against the server. */
async function serverSignIn(password){
  const resp = await fetch(API + '/api/auth/login', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ password }) });
  const data = await resp.json().catch(()=>({}));
  if(!resp.ok){
    const e = new Error(typeof data.detail === 'string' ? data.detail : 'Incorrect password.');
    e.status = resp.status; throw e;
  }
  return data; // { access_token, refresh_token, expires_in, role, user:{email} }
}

/* Returns { data } on success, { fatal:true } if the server rejected the
   refresh token (sign in again), { fatal:false } for a transient problem. */
async function supabaseRefresh(refreshToken){
  try{
    const resp = await fetch(API + '/api/auth/refresh', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ refresh_token: refreshToken }) });
    if(resp.ok) return { data: await resp.json() };
    return { fatal: resp.status >= 400 && resp.status < 500 && resp.status !== 429 };
  }catch(e){ return { fatal: false }; }
}

/* If the access token is at/near expiry, refresh it. Single-flight: several
   parallel RPCs share ONE refresh request, because with refresh-token
   rotation a second request reusing the same refresh token is rejected and
   can invalidate the whole session. */
let refreshInFlight = null;
async function ensureFreshSession(){
  if(!currentSession) return;
  if(currentSession.expires_at - Date.now() > 60000) return; // more than a minute left
  if(!refreshInFlight){
    refreshInFlight = (async () => {
      const r = await supabaseRefresh(currentSession.refresh_token);
      if(!currentSession) return; // logged out while waiting
      if(r.data){
        saveSession({
          access_token: r.data.access_token,
          refresh_token: r.data.refresh_token,
          expires_at: Date.now() + (r.data.expires_in * 1000),
          email: currentSession.email,
          role: currentSession.role
        });
      }else if(r.fatal){
        logout();
      }
      // transient failure: keep the session; the next call retries the refresh
    })().finally(() => { refreshInFlight = null; });
  }
  await refreshInFlight;
}

async function handleLogin(){
  const displayName = document.getElementById('loginEmail').value.trim();
  const password = document.getElementById('loginPassword').value;
  const ipErrorEl = document.getElementById('ipError');
  ipErrorEl.classList.remove('show');

  if(!password){
    alert('Please enter your password.');
    return;
  }

  /* Password-only login: try this password against each known account in
     turn. The typed "email" above is just a display label -- it is never
     sent anywhere and never checked. Whichever real account's password
     matches (verified by Supabase's own server, not by this code) decides
     the role. A wrong password matches none of them and fails every try. */
  let authData = null, role = null, loginMsg = 'Incorrect password.';
  try{
    authData = await serverSignIn(password);
    role = authData.role;
  }catch(e){
    authData = null;
    if(e && e.status === 429) loginMsg = e.message;
    else if(e && !e.status) loginMsg = 'Cannot reach the server. Is it running?';
  }

  if(!authData){
    ipErrorEl.textContent = loginMsg;
    ipErrorEl.classList.add('show');
    return;
  }

  currentRole = role;
  const shownName = displayName || authData.user.email;
  saveSession({
    access_token: authData.access_token,
    refresh_token: authData.refresh_token,
    expires_at: Date.now() + (authData.expires_in * 1000),
    email: shownName,
    role
  });

  document.getElementById('loginScreen').style.display = 'none';
  document.getElementById('dashScreen').style.display = 'block';
  document.getElementById('avatarInit').textContent = shownName[0].toUpperCase();
  document.getElementById('avatarInit').title = shownName + ' (' + currentRole + ')';

  applyRolePermissions();
  await loadPatients();
  renderAll();
}

function applyRolePermissions(){
  const isViewer = currentRole === 'viewer';
  const toHide = ['btnUploadData', 'btnExport', 'btnDedupe', 'btnDeleteFiltered', 'btnDeleteAll', 'btnReset', 'patientRecordsTitle', 'patientRecordsCard'];
  toHide.forEach(id=>{
    const el = document.getElementById(id);
    if(el) el.style.display = isViewer ? 'none' : '';
  });
  // Not available in server (large-data) mode: hide instead of showing an alert. Remove an id here once it is re-implemented server-side.
  ['btnExport', 'btnDeleteFiltered', 'btnDedupe'].forEach(id => {
    const el = document.getElementById(id);
    if(el) el.style.display = 'none';
  });
}

/* duplicate exportDataToExcel() removed - the server-mode version near the end of the file is the one that runs */

/* ---------------- UPLOAD NEW DATA (Excel / CSV) ----------------
   Lets an admin add a batch of records by uploading a spreadsheet instead
   of typing them in one at a time. Every uploaded row is pushed through the
   EXACT SAME preprocessing.py-ported pipeline used elsewhere on this page
   (Preprocess.preprocessData: column mapping, cleaning and standardization,
   then the dataset-level validation: missing name,
   clinically-implausible values, and full_name+phone+exam_date duplicates
   against both the new batch and whatever is already saved). There is no
   separate/looser cleaning path for uploaded data. */
function toggleSettingsMenu(event){
  if(event) event.stopPropagation();
  const menu = document.getElementById('settingsMenu');
  if(menu) menu.classList.toggle('open');
}

function closeSettingsMenu(){
  const menu = document.getElementById('settingsMenu');
  if(menu) menu.classList.remove('open');
}

document.addEventListener('click', function(e){
  const dropdown = document.getElementById('settingsDropdown');
  const menu = document.getElementById('settingsMenu');
  if(menu && menu.classList.contains('open') && dropdown && !dropdown.contains(e.target)){
    menu.classList.remove('open');
  }
});

function triggerUploadData(){
  if(currentRole === 'viewer'){
    alert('Your access is view-only. Uploading data is not available for this account.');
    return;
  }
  document.getElementById('uploadDataInput').click();
}

async function handleUploadDataFile(event){
  const input = event.target;
  const file = input.files && input.files[0];
  if(!file) return;

  const btn = document.getElementById('btnUploadData');
  const originalLabel = btn ? btn.innerHTML : '';
  const setLabel = txt => { if(btn) btn.innerHTML = txt; };
  if(btn){ btn.disabled = true; btn.innerHTML = '⭱ Uploading…'; }

  try{
    await ensureFreshSession();
    if(!currentSession){
      alert('Your session had expired and could not be refreshed, so you were logged out. Please log in again and retry the upload.');
      return;
    }
    // The server reads the file, runs the same preprocessing as the Python
    // pipeline, and saves it -- the browser only sends the file.
    const fd = new FormData();
    fd.append('file', file, file.name);
    const h = supabaseHeaders(); delete h['Content-Type'];
    const resp = await fetch(API + '/api/upload', { method:'POST', headers: h, body: fd });
    if(!resp.ok) throw await apiError(resp, 'upload');
    const { job_id } = await resp.json();

    let job;
    try{
      job = await pollJob(job_id, m => setLabel('⭱ ' + String(m).slice(0, 40) + '…'));
    }catch(e){
      const j = e.job || {};
      if(j.code === 'MISSING_REQUIRED_COLUMNS'){
        alert(tf('pp-err-missing-cols', { cols: (j.missing || []).join(', '), present: (j.present || []).join(', ') || '—' }));
        return;
      }
      throw e;
    }
    const r = job.result || {};
    await loadPatients();
    renderAll();
    const rep = r.report || {};
    if(r.rows_rejected) rep.rows_rejected_on_save = r.rows_rejected;
    showPreprocessReport({
      fileName: file.name, sheetName: r.sheet_name, ignoredSheets: r.ignored_sheets || [],
      report: rep, rowsIn: r.rows_in || 0, rowsAdded: r.rows_added || 0
    });
  }catch(e){
    console.error('Upload failed', e);
    const detail = (e && (e.message || (e.toString && e.toString()))) || 'Unknown error';
    if(e && e.status === 401){
      alert('Your session expired and the server rejected the request. Nothing was saved. Please log in again and retry the upload.\n\nDetails: ' + detail);
    }else{
      alert('The upload could not be completed.\n\nDetails: ' + detail);
    }
  }finally{
    if(btn){ btn.disabled = false; btn.innerHTML = originalLabel; }
    input.value = '';
  }
}

/* Reads an uploaded .xlsx/.xls/.csv file and resolves to
   { rows, sheetName, ignoredSheets }: `rows` are plain objects keyed by the
   file's header row (RAW column names -- alias resolution happens in the
   preprocessing pipeline). CSV goes through PapaParse; Excel formats go
   through SheetJS. Only the first sheet is imported; the names of any other
   sheets are returned so the report can say they were not read. */
function parseUploadedFile(file){
  const isCsv = /\.csv$/i.test(file.name);
  return new Promise((resolve, reject) => {
    if(isCsv){
      Papa.parse(file, {
        header: true,
        skipEmptyLines: true,
        complete: (results) => resolve({ rows: results.data || [], sheetName: null, ignoredSheets: [] }),
        error: (err) => reject(err)
      });
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => {
      try{
        const data = new Uint8Array(e.target.result);
        if(!data.length){ reject(new Error('The selected file is empty (0 bytes) -- it may not have finished downloading from Drive.')); return; }
        const wb = XLSX.read(data, { type: 'array' });
        const firstSheet = wb.SheetNames[0];
        const ws = wb.Sheets[firstSheet];
        let rows = XLSX.utils.sheet_to_json(ws, { defval: null });

        if(!rows.length){
          // sheet_to_json trusts the sheet's declared dimension (!ref) to know
          // how far to read. Some export paths used for very large files (e.g.
          // openpyxl's "write-only" streaming mode) write that dimension tag
          // wrong or omit it, which makes an otherwise-full sheet look empty.
          // Recompute the real used range from the actual cell addresses and
          // retry once before giving up.
          const cellKeyRe = /^[A-Z]+[0-9]+$/;
          let maxR = -1, maxC = -1, minR = Infinity, minC = Infinity;
          for(const key in ws){
            if(!cellKeyRe.test(key)) continue;
            const addr = XLSX.utils.decode_cell(key);
            if(addr.r > maxR) maxR = addr.r;
            if(addr.c > maxC) maxC = addr.c;
            if(addr.r < minR) minR = addr.r;
            if(addr.c < minC) minC = addr.c;
          }
          if(maxR >= 0){
            const repairedRef = XLSX.utils.encode_range({ s:{r:minR,c:minC}, e:{r:maxR,c:maxC} });
            console.warn('[upload] "'+firstSheet+'" reported no rows with !ref="'+(ws['!ref']||'(none)')+'" -- repairing to "'+repairedRef+'" and retrying');
            ws['!ref'] = repairedRef;
            rows = XLSX.utils.sheet_to_json(ws, { defval: null });
          }
        }

        console.log('[upload] file="'+file.name+'" sheet="'+firstSheet+'" ref="'+ws['!ref']+'" rows='+rows.length);
        resolve({ rows, sheetName: firstSheet, ignoredSheets: wb.SheetNames.slice(1) });
      }catch(err){ reject(err); }
    };
    reader.onerror = () => reject(new Error('FileReader error: ' + (reader.error ? reader.error.message : 'could not read bytes from the selected file (permission or content:// access issue)')));
    reader.readAsArrayBuffer(file);
  });
}

/* ---------------- PREPROCESSING REPORT DIALOG ---------------- */
function tf(key, vars){
  let s = t(key);
  Object.keys(vars || {}).forEach(k => { s = s.split('{' + k + '}').join(vars[k]); });
  return s;
}
function escHtml(v){
  return String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function buildPreprocessReportHtml(ctx){
  const r = ctx.report || {};
  const skipped = Math.max(ctx.rowsIn - ctx.rowsAdded, 0);
  const num = n => Number(n).toLocaleString();

  const tile = (label, value, cls) =>
    `<div class="pp-tile ${cls||''}"><div class="pp-tile-v">${num(value)}</div><div class="pp-tile-l">${escHtml(label)}</div></div>`;
  const row = (label, n) => `<tr><td>${escHtml(label)}</td><td class="pp-n">${num(n)}</td></tr>`;

  let html = `<div class="pp-file">${escHtml(t('pp-file'))}: <b>${escHtml(ctx.fileName)}</b>` +
    (ctx.sheetName ? ` · ${escHtml(t('pp-sheet'))}: <b>${escHtml(ctx.sheetName)}</b>` : '') + `</div>`;
  if(ctx.ignoredSheets && ctx.ignoredSheets.length){
    html += `<div class="pp-warn">${escHtml(tf('pp-ignored-sheets', { v: ctx.ignoredSheets.join(', ') }))}</div>`;
  }
  html += `<div class="pp-tiles">${tile(t('pp-rows-in'), ctx.rowsIn)}${tile(t('pp-rows-added'), ctx.rowsAdded, 'ok')}${tile(t('pp-rows-skipped'), skipped, skipped ? 'warn' : '')}</div>`;

  // ---- rows not added
  const out = r.outlier_removal || {};
  const perCol = out.bounds_and_counts_per_column || {};
  const outlierCols = Object.keys(perCol).filter(c => perCol[c].outlier_count > 0);
  const skipRows = [];
  if(r.rows_removed_missing_full_name) skipRows.push(row(t('pp-missing-name'), r.rows_removed_missing_full_name));
  if(r.duplicates_removed_by_name_phone_date) skipRows.push(row(t('pp-dup-file'), r.duplicates_removed_by_name_phone_date));
  if(r.duplicates_already_saved) skipRows.push(row(t('pp-dup-saved'), r.duplicates_already_saved));
  if(out.rows_removed_total){
    skipRows.push(row(t('pp-outliers'), out.rows_removed_total));
    outlierCols.forEach(c => skipRows.push(
      `<tr class="pp-sub"><td>${escHtml(c)} (${perCol[c].lower_bound}–${perCol[c].upper_bound})</td><td class="pp-n">${num(perCol[c].outlier_count)}</td></tr>`));
  }
  if(skipRows.length){
    html += `<h4>${escHtml(t('pp-sec-skipped'))}</h4><table class="pp-table">${skipRows.join('')}</table>`;
  }

  // ---- columns
  const renames = r.column_renames || {};
  const renameKeys = Object.keys(renames);
  html += `<h4>${escHtml(t('pp-sec-columns'))}</h4>`;
  if(r.source_id_resolved) html += `<div class="pp-line">${escHtml(t('pp-layout'))}: <b>${escHtml(r.source_id_resolved)}</b></div>`;
  if(renameKeys.length){
    html += `<div class="pp-line">${escHtml(t('pp-matched'))}:</div><div class="pp-chips">` +
      renameKeys.map(k => `<span class="pp-chip">${escHtml(k)} → ${escHtml(renames[k])}</span>`).join('') + `</div>`;
  }
  const ign = (r.unmatched_columns || []).concat(r.duplicate_target_columns_ignored || []);
  if(ign.length){
    html += `<div class="pp-line">${escHtml(t('pp-ignored'))}:</div><div class="pp-chips">` +
      ign.map(k => `<span class="pp-chip pp-chip-warn">${escHtml(k)}</span>`).join('') + `</div>`;
  }
  if((r.dropped_source_native_columns || []).length){
    html += `<div class="pp-line">${escHtml(t('pp-dropped'))}: ${r.dropped_source_native_columns.map(escHtml).join(', ')}</div>`;
  }

  // ---- cleaning applied
  const L = [];
  if(r.missing_tokens_converted) L.push(tf('pp-l-missing', { n: num(r.missing_tokens_converted) }));
  ['exam_date', 'birth_date'].forEach(c => {
    const hj = r[c + '_hijri_converted'];
    if(hj) L.push(tf('pp-l-hijri', { n: num(hj.count), col: c }) + (hj.samples && hj.samples.length ? ` (${hj.samples.slice(0,3).map(escHtml).join('; ')})` : ''));
    const bad = r[c + '_flagged_raw_values'];
    if(bad) L.push(tf('pp-l-baddate', { n: num(bad.count), col: c }) + (bad.samples && bad.samples.length ? ` (${bad.samples.slice(0,3).map(escHtml).join('; ')})` : ''));
  });
  const ag = r.age_summary || {};
  if(ag.calculated_from_birth_date) L.push(tf('pp-l-age', { n: num(ag.calculated_from_birth_date) }));
  const gf = r.gender_missing_filled || {};
  if(gf.count) L.push(tf('pp-l-gender-fill', { n: num(gf.count), v: gf.fill_value }));
  if(r.unmapped_gender_values && r.unmapped_gender_values.length) L.push(tf('pp-l-gender-unmapped', { v: r.unmapped_gender_values.map(escHtml).join(', ') }));
  if(r.height_weight_swaps_fixed) L.push(tf('pp-l-swap', { n: num(r.height_weight_swaps_fixed) }));
  const bm = r.bmi_summary || {};
  if(bm.calculated_from_height_weight) L.push(tf('pp-l-bmi', { n: num(bm.calculated_from_height_weight) }));
  if(bm.reported_bmi_overridden_by_calculated_diff_gt_0_5) L.push(tf('pp-l-bmi-over', { n: num(bm.reported_bmi_overridden_by_calculated_diff_gt_0_5) }));
  if(r.sentinel_phone_values_flagged) L.push(tf('pp-l-sentinel', { n: num(r.sentinel_phone_values_flagged) }));
  const ar = r.arabic_letter_normalizations || {};
  const arTotal = Object.keys(ar).reduce((s, k) => s + ar[k], 0);
  if(arTotal) L.push(tf('pp-l-arabic', { n: num(arTotal) }));
  const ls = r.location_split || {};
  const lsTotal = (ls.resolved_city_via_lexicon || 0) + (ls.city_recovered_embedded_no_delimiter || 0) + (ls.city_via_positional_fallback_not_lexicon || 0);
  if(lsTotal) L.push(tf('pp-l-city', { n: num(lsTotal) }));

  html += `<h4>${escHtml(t('pp-sec-clean'))}</h4>`;
  html += L.length ? `<ul class="pp-list">${L.map(x => `<li>${x}</li>`).join('')}</ul>` : `<div class="pp-line">${escHtml(t('pp-l-nothing'))}</div>`;
  return html;
}

function showPreprocessReport(ctx){
  document.getElementById('ppReportBody').innerHTML = buildPreprocessReportHtml(ctx);
  document.getElementById('ppReportOverlay').classList.add('open');
}
function closePreprocessReport(){
  document.getElementById('ppReportOverlay').classList.remove('open');
}

/* ---------------- DELETE DATA (admin only) ----------------
   Two options in the Settings menu:
     * Delete filtered records -- removes exactly the records matching the
       filters currently applied (handy for removing one bad upload).
     * Delete ALL data        -- empties the table.
   BOTH require an admin password, re-verified with Supabase at the moment of
   deleting (see askAdminPasswordForDelete).
   Deletion runs in batches with progress, and the table is re-read from the
   database afterwards so the result shown is what actually remains (if the
   database silently refuses a delete, e.g. a permissions rule, the report
   says so instead of claiming success). Deleted rows cannot be recovered
   from the page -- take a backup in Supabase first. */
let lastDeleteGrant = null;   // short-lived permission returned by the server after the admin password is re-checked

/* Re-checks an ADMIN password on the server before any delete. The server
   answers with a 2-minute grant that the delete call must present. */
async function verifyAdminPassword(password){
  try{
    await ensureFreshSession();
    const resp = await fetch(API + '/api/auth/verify-admin', { method:'POST', headers: supabaseHeaders(), body: JSON.stringify({ password }) });
    if(!resp.ok) return false;
    const j = await resp.json();
    if(j.ok){ lastDeleteGrant = j.grant; return true; }
  }catch(e){ console.error(e); }
  return false;
}

/* Shows the password dialog. Resolves true only after a verified admin
   password; false if cancelled or after 3 wrong attempts. */
function askAdminPasswordForDelete(message){
  return new Promise(resolve => {
    const ov = document.getElementById('deleteAuthOverlay');
    const input = document.getElementById('deleteAuthPassword');
    const err = document.getElementById('deleteAuthError');
    const okBtn = document.getElementById('deleteAuthOk');
    const cancelBtn = document.getElementById('deleteAuthCancel');
    document.getElementById('deleteAuthMsg').textContent = message;
    input.value = ''; err.textContent = '';
    ov.classList.add('open'); setTimeout(() => input.focus(), 0);

    let attempts = 0, busy = false;
    const finish = result => {
      ov.classList.remove('open');
      okBtn.onclick = cancelBtn.onclick = input.onkeydown = null;
      input.value = '';
      okBtn.disabled = false; okBtn.textContent = t('del-confirm');
      resolve(result);
    };
    const submit = async () => {
      if(busy) return;
      const pw = input.value;
      if(!pw){ err.textContent = t('del-enter-pw'); return; }
      busy = true; okBtn.disabled = true; okBtn.textContent = t('del-verifying'); err.textContent = '';
      const ok = await verifyAdminPassword(pw);
      busy = false; okBtn.disabled = false; okBtn.textContent = t('del-confirm');
      if(ok){ finish(true); return; }
      attempts++; input.value = '';
      if(attempts >= 3){ finish(false); alert(t('del-locked')); return; }
      err.textContent = t('del-wrong-pw'); input.focus();
    };
    okBtn.onclick = submit;
    cancelBtn.onclick = () => finish(false);
    input.onkeydown = e => { if(e.key === 'Enter') submit(); else if(e.key === 'Escape') finish(false); };
  });
}

/* duplicate deleteFilteredData() removed - the server-mode version near the end of the file is the one that runs */

async function deleteAllData(){
  if(currentRole === 'viewer'){ alert('Your access is view-only. Deleting data is not available for this account.'); return; }
  const total = (serverBounds && serverBounds.total) || 0;
  if(!total){ alert('The database has no records -- nothing to delete.'); return; }
  lastDeleteGrant = null;
  if(!(await askAdminPasswordForDelete(tf('del-msg-all', { n: total.toLocaleString() })))) return;
  const btn = document.getElementById('btnDeleteAll');
  const originalLabel = btn ? btn.innerHTML : '';
  if(btn) btn.disabled = true;
  try{
    await ensureFreshSession();
    const resp = await fetch(API + '/api/patients/delete-all', { method:'POST', headers: supabaseHeaders(), body: JSON.stringify({ grant: lastDeleteGrant }) });
    if(!resp.ok) throw await apiError(resp, 'delete all');
    const { job_id } = await resp.json();
    const job = await pollJob(job_id, m => { if(btn) btn.innerHTML = '🗑 ' + String(m).slice(0, 40); });
    filterOptionsBuilt = false;
    await loadPatients();
    renderAll();
    alert(`Delete ALL data: ${Number((job.result || {}).deleted || 0).toLocaleString()} record(s) deleted.`);
  }catch(e){
    console.error('Delete all failed', e);
    alert('Delete ALL data did not complete.\n\nDetails: ' + ((e && e.message) || e));
    try{ filterOptionsBuilt = false; await loadPatients(); renderAll(); }catch(_){}
  }finally{
    lastDeleteGrant = null;
    if(btn){ btn.disabled = false; btn.innerHTML = originalLabel; }
  }
}

function logout(){
  document.getElementById('dashScreen').style.display = 'none';
  document.getElementById('loginScreen').style.display = 'flex';
  clearSession();
}

async function refreshData(){
  const btn = document.getElementById('btnReset');
  const originalLabel = btn ? btn.innerHTML : '';
  if(btn){ btn.disabled = true; btn.innerHTML = '↺ Refreshing…'; }
  try{
    // Force-drop any cached copy of the remote dataset (old + new records)
    // and re-download it, so anything added since this page was opened
    // (by this user or anyone else using the dashboard) shows up now.
    if(window.storage && typeof window.storage.refresh === 'function'){
      await window.storage.refresh();
    }
    await loadPatients();
    renderAll();
  }catch(e){
    console.error('Refresh failed', e);
    alert('Could not refresh data. Please check your connection and try again.');
  }finally{
    if(btn){ btn.disabled = false; btn.innerHTML = originalLabel; }
  }
}

/* ---------------- STORAGE ---------------- */
/* duplicate loadPatients() removed - the server-mode version near the end of the file is the one that runs */

/* NOTE: the old persist() that rewrote the entire `patients` array as one
   JSON blob is gone -- every write path below now does a targeted
   insert/update/delete against the `patients` table instead. */

/* ---------------- BMI HELPERS ---------------- */
function computeBmi(p){
  if(p.bmi) return Number(p.bmi);
  if(p.height_cm && p.weight_kg){
    const h = p.height_cm/100;
    return Math.round((p.weight_kg/(h*h))*10)/10;
  }
  return null;
}
function bmiCategory(bmi){
  if(bmi==null) return 'Unknown';
  if(bmi < 18.5) return 'Underweight';
  if(bmi < 25) return 'Normal';
  if(bmi < 30) return 'Overweight';
  return 'Obese';
}
function categoryClass(cat){
  return {Underweight:'under', Normal:'normal', Overweight:'over', Obese:'obese', Unknown:'normal'}[cat] || 'normal';
}

/* ---------------- MODAL ---------------- */
function openModal(record){
  editingId = record ? record.id : null;
  document.getElementById('modalTitle').textContent = record ? 'Edit patient record' : 'Add patient record';
  document.getElementById('f_exam_date').value = record ? record.exam_date : '';
  document.getElementById('f_full_name').value = record ? record.full_name : '';
  document.getElementById('f_gender').value = record && record.gender ? record.gender : '';
  document.getElementById('f_phone').value = record ? record.phone : '';
  document.getElementById('f_age').value = record ? record.age : '';
  document.getElementById('f_height').value = record ? record.height_cm : '';
  document.getElementById('f_weight').value = record ? record.weight_kg : '';
  document.getElementById('f_bmi').value = record && record.bmi ? record.bmi : '';
  document.getElementById('f_sugar').value = record ? record.blood_sugar : '';
  document.getElementById('f_bp').value = record ? record.bp_systolic : '';
  document.getElementById('f_practitioner').value = record ? record.practitioner : '';
  document.getElementById('f_location').value = record ? record.location : '';
  document.getElementById('f_email').value = record && record.email ? record.email : '';
  document.getElementById('f_national_id').value = record && record.national_id ? record.national_id : '';
  document.getElementById('f_birth_date').value = record && record.birth_date ? record.birth_date : '';
  document.getElementById('f_city').value = record && record.city ? record.city : '';
  document.getElementById('f_neighborhood').value = record && record.neighborhood ? record.neighborhood : '';
  document.getElementById('f_marital_status').value = record && record.marital_status ? record.marital_status : '';
  document.getElementById('f_family_size').value = record && record.family_size ? record.family_size : '';
  document.getElementById('f_has_children').value = record && record.has_children ? record.has_children : '';
  document.getElementById('f_workplace').value = record && record.workplace ? record.workplace : '';
  document.getElementById('f_skin_disease').value = record && record.skin_disease ? record.skin_disease : '';
  document.getElementById('f_skin_type').value = record && record.skin_type ? record.skin_type : '';
  document.getElementById('f_obesity_actions_taken').value = record && record.obesity_actions_taken ? record.obesity_actions_taken : '';
  document.getElementById('f_obesity_medications').value = record && record.obesity_medications ? record.obesity_medications : '';
  document.getElementById('f_cholesterol').value = record && record.cholesterol ? record.cholesterol : '';
  document.getElementById('modalOverlay').classList.add('open');
}
function closeModal(){
  document.getElementById('modalOverlay').classList.remove('open');
}
async function fetchPossibleDuplicates(prepRows, excludeId){
  try{
    const first = prepRows && prepRows[0];
    if(!first) return [];
    const s = Preprocess.toSiteRecord(first);
    if(!s || !s.full_name) return [];
    await ensureFreshSession();
    const resp = await fetch(API + '/api/patients/duplicates?full_name=' + encodeURIComponent(s.full_name) + '&exclude_id=' + Number(excludeId || 0), { headers: supabaseHeaders() });
    if(!resp.ok) throw new Error('status ' + resp.status);
    return await resp.json();
  }catch(e){
    console.warn('Duplicate lookup failed; saving without the duplicate check', e);
    return [];
  }
}
async function saveRecord(){
  // Raw form values, keyed by the SAME canonical field names used by the
  // spreadsheet-import pipeline (Preprocess.COLUMN_ALIASES), so
  // a manually-typed record is normalized through the identical
  // preprocessing.py-ported cleaning logic as an uploaded row -- no
  // separate/duplicate cleaning code path.
  const rawRow = {
    exam_date: document.getElementById('f_exam_date').value,
    full_name: document.getElementById('f_full_name').value,
    gender: document.getElementById('f_gender').value,
    phone: document.getElementById('f_phone').value,
    age: document.getElementById('f_age').value,
    height_cm: document.getElementById('f_height').value,
    weight_kg: document.getElementById('f_weight').value,
    bmi: document.getElementById('f_bmi').value,
    blood_sugar: document.getElementById('f_sugar').value,
    bp_systolic: document.getElementById('f_bp').value,
    practitioner: document.getElementById('f_practitioner').value,
    location: document.getElementById('f_location').value,
    email: document.getElementById('f_email').value,
    national_id: document.getElementById('f_national_id').value,
    birth_date: document.getElementById('f_birth_date').value,
    city: document.getElementById('f_city').value,
    neighborhood: document.getElementById('f_neighborhood').value,
    marital_status: document.getElementById('f_marital_status').value,
    family_size: document.getElementById('f_family_size').value,
    has_children: document.getElementById('f_has_children').value,
    workplace: document.getElementById('f_workplace').value,
    skin_disease: document.getElementById('f_skin_disease').value,
    skin_type: document.getElementById('f_skin_type').value,
    obesity_actions_taken: document.getElementById('f_obesity_actions_taken').value,
    obesity_medications: document.getElementById('f_obesity_medications').value,
    cholesterol: document.getElementById('f_cholesterol').value
  };

  // Preserve the stored diastolic reading on edit (the form has no field for it).
  rawRow.bp_diastolic = editingId ? (((tableRows.find(p => Number(p.id) === Number(editingId)) || patients.find(p => p.id === editingId) || {}).bp_diastolic) ?? '') : '';

  // PREPROCESSING: the SAME pipeline used for spreadsheet uploads. A blank
  // exam date defaults to today here (form convenience only -- uploads never
  // invent a date). Height/weight are optional on the form.
  let prep;
  try{
    prep = Preprocess.preprocessData([rawRow], {
      requiredFields: [], defaultExamDate: new Date().toISOString().slice(0, 10)
    });
  }catch(e){
    console.error('Preprocessing failed', e);
    alert('This record could not be processed and was NOT saved.\n\nDetails: ' + ((e && e.message) || e));
    return;
  }

  // Same duplicate rule as uploads (name + phone + exam date). When editing,
  // the record's own previous version is excluded so it doesn't collide.
  // Server mode keeps no patient list in the browser, so look up possible
  // duplicates (same name) in the database instead of an empty array.
  const compareAgainst = await fetchPossibleDuplicates(prep.rows, editingId);
  const remaining = Preprocess.dropRowsAlreadySaved(prep.rows, buildSavedKeySet(compareAgainst), prep.report);

  if(remaining.length === 0){
    const rep = prep.report;
    let reason = 'This record could not be validated and was NOT saved.';
    if(rep.rows_removed_missing_full_name) reason = 'Full name is required. The record was NOT saved.';
    else if(rep.outlier_removal && rep.outlier_removal.rows_removed_total){
      const cols = Object.entries(rep.outlier_removal.bounds_and_counts_per_column || {})
        .filter(([, v]) => v.outlier_count > 0)
        .map(([c, v]) => `${c} (${v.lower_bound}–${v.upper_bound})`).join(', ');
      reason = 'One or more values are outside the clinically plausible range: ' + cols + '. Please double-check the entered values. The record was NOT saved.';
    }
    else if(rep.duplicates_already_saved || rep.duplicates_removed_by_name_phone_date) reason = 'A record with this exact name, phone, and exam date already exists. The record was NOT saved.';
    alert(reason);
    return;
  }
  const finalRec = Preprocess.toSiteRecord(remaining[0]);
  finalRec.id = editingId || finalRec.id;

  const saveBtn = document.querySelector('#modalOverlay .btn-save');
  if(saveBtn){ saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }

  // DATABASE WRITE: a single targeted INSERT (new record) or UPDATE
  // (existing record) against the `patients` table -- not a re-read and
  // rewrite of the whole dataset. Only close the modal / report success
  // once the database actually confirms the write -- a failed insert must
  // not look like a success.
  let saveOk = false;
  try{
    if(editingId){
      const { id, ...patch } = finalRec;
      const rows = await patientsUpdate(editingId, patch);
      if(rows[0]){
        patients = patients.map(p => p.id === editingId ? rows[0] : p);
        saveOk = true;
      }
    }else{
      const { id, ...newRow } = finalRec; // let the DB assign the id
      const rows = await patientsInsert([newRow]);
      if(rows[0]){
        patients = patients.concat([rows[0]]);
        saveOk = true;
      }
    }
  }catch(e){
    console.error('Save record failed', e);
    window.__lastSaveError = (e && e.message) || String(e);
    saveOk = false;
  }

  if(saveBtn){ saveBtn.disabled = false; saveBtn.textContent = 'Save record'; }

  if(!saveOk){
    alert('Could not save this record to the database. The record was NOT added.\n\nDetails: ' + (window.__lastSaveError || 'unknown'));
    return;
  }

  closeModal();
  await loadPatients();
  renderAll();
  alert(editingId ? 'Record updated successfully.' : 'Record added successfully.');
}
async function deleteRecord(id){
  if(!confirm('Delete this record?')) return;
  const previousPatients = patients;
  patients = patients.filter(p => p.id !== id);
  try{
    await patientsDeleteById(id);
  }catch(e){
    console.error('Delete failed', e);
    patients = previousPatients; // roll back -- the database wasn't actually updated
    alert('Could not delete this record from the database. Please check your connection and try again.');
    return;
  }
  await loadPatients();
  renderAll();
}

/* ==========================================================================
   PREPROCESSING PIPELINE  --  JavaScript port of preprocessing.py + utils.py
   ==========================================================================
   Every row that enters the dashboard (spreadsheet upload, the Add/Edit
   form, and records loaded back from the database) is pushed through this
   one pipeline, so there is a single cleaning code path in the whole app.

   Mirrors, step for step and in the same order:

     standardize_source():
       map_columns -> validate_required_columns -> standardize_missing ->
       standardize_dtypes -> calculate_age_from_birth_date ->
       normalize_categoricals -> split_location_name -> fill_missing_gender ->
       standardize_units -> flag_out_of_range_values ->
       flag_known_sentinel_phones -> fix_height_weight_swap ->
       calculate_bmi_from_height_weight
     finalize_dataset():
       drop_missing_name_rows -> drop_duplicate_rows -> drop_outlier_rows ->
       add_age_group -> add_bmi_category -> finalize_columns (sort)

   Internally rows use the STANDARD_SCHEMA names from preprocessing.py
   (blood_sugar_mgdl, blood_pressure_systolic, practitioner_name,
   location_name, ...). toSiteRecord() converts a finished row into the shape
   the `patients` table / dashboard uses (blood_sugar, bp_systolic,
   practitioner, location, ...).

   Deliberate differences from the Python version (browser constraints):
     * Hijri dates are converted with the same Umm al-Qura month table that
       the `hijridate` package uses (embedded below), so results match.
     * Unresolved values are never guessed: they become null, same as NaN.
     * Unmatched source columns are reported and ignored (the `patients`
       table has no place to store unknown columns).
     * Arabic-Indic digits are converted to ASCII before number/date parsing
       (Python's float()/\d accept them natively, JS's Number() does not).
   ========================================================================== */
const Preprocess = (function(){
'use strict';

/* ---------------------------------------------------------------------------
   1. CONFIGURATION  (preprocessing.py section 1 -- keep in sync)
--------------------------------------------------------------------------- */
const CORE_MEASUREMENT_FIELDS = ['height_cm', 'weight_kg'];
const OPTIONAL_FIELDS = [
  'full_name', 'phone', 'age', 'birth_date', 'gender', 'bmi',
  'blood_sugar_mgdl', 'blood_pressure_systolic', 'blood_pressure_diastolic',
  'practitioner_name', 'location_name', 'exam_date'
];
const STANDARD_SCHEMA = CORE_MEASUREMENT_FIELDS.concat(OPTIONAL_FIELDS, ['data_source']);
const DEFAULT_REQUIRED_FIELDS = ['height_cm', 'weight_kg'];

const COLUMN_ALIASES = {
  full_name:        ['fullname', 'full_name', 'name', 'الاسم', 'الأسم', 'patient_name'],
  phone:            ['phone', 'mobile', 'رقم_الجوال', 'phone_number'],
  email:            ['email', 'e_mail', 'الايميل', 'الإيميل'],
  national_id:      ['id', 'national_id', 'nationalid'],
  age:              ['age', 'العمر'],
  birth_date:       ['birth_date', 'birthdate', 'date_of_birth', 'dob', 'تاريخ_الميلاد', 'تاريخ_ميلاد'],
  gender:           ['gender', 'sex', 'النوع_ذكر_انثى', 'النوع', 'الجنس'],
  height_cm:        ['height', 'height_cm', 'الطول', 'patient_height'],
  weight_kg:        ['weight', 'weight_kg', 'الوزن', 'patient_weight', 'weigh_kg'],
  bmi:              ['bmi', 'body_mass_index', 'bmi_optional', 'bmi_option', 'bmioption'],
  blood_sugar_mgdl: ['blood_sugar', 'sugar', 'glucose', 'سكر_الدم', 'السكر', 'blood_suger', 'blood_suger_mgdl'],
  blood_pressure_systolic: ['blood_pressure', 'bp', 'bp_systolic', 'systolic', 'systolic_bp',
                            'ضغط_الدم', 'الضغط', 'blood_presule', 'blood_presule_systolic'],
  blood_pressure_diastolic: ['bp_diastolic', 'diastolic'],
  cholesterol_mgdl: ['cholesterol', 'كوليسترول'],
  practitioner_name: ['healthpractitionername', 'practitioner', 'practitioner_name', 'doctor', 'اسم_الممارس_الصحي'],
  location_name:    ['locationname', 'location', 'location_name', 'مكان_الخدمة', 'branch', 'موقع_الفحص'],
  exam_date:        ['date', 'exam_date', 'examdate', 'visit_date', 'التاريخ', 'تاريخ_الفحص'],
  city:             ['city', 'المدينه', 'المدينة'],
  neighborhood:     ['neighborhood', 'district', 'الحي'],
  marital_status:   ['marital_status', 'الحاله_الاجتماعيه'],
  family_size:      ['family_size', 'household_size', 'عدد_افراد_الاسره'],
  workplace:        ['workplace', 'work_environment', 'مكان_العمل'],
  skin_disease:     ['skin_disease', 'مرض_جلدي'],
  skin_type:        ['skin_type', 'نوع_البشره'],
  has_children:     ['has_children', 'children', 'هل_لديك_اطفال', 'لديك_اطفال', 'الاطفال'],
  obesity_actions_taken: ['obesity_actions_taken', 'اتخذت_اجراءات_لمكافحه_السمنه'],
  obesity_medications:   ['obesity_medications', 'ادويه_علاج_السمنه']
};

const SOURCE_REGISTRY = {
  examinations: {
    FullName: 'full_name', HealthPractitionerName: 'practitioner_name',
    LocationName: 'location_name', Date: 'exam_date', Age: 'age', BMI: 'bmi',
    Phone: 'phone', Weight: 'weight_kg', Height: 'height_cm'
  },
  sokkar_crm: {
    'الرقم': null,                       // source-native ID column -- intentionally dropped
    'الأسم ': 'full_name', 'الأسم': 'full_name',
    'رقم الجوال': 'phone', 'العمر': 'age', 'الطول': 'height_cm', 'الوزن': 'weight_kg',
    'سكر الدم': 'blood_sugar_mgdl', 'ضغط الدم': 'blood_pressure_systolic',
    'مكان الخدمة': 'location_name', 'النوع ( ذكر - أنثى )': 'gender', 'التاريخ': 'exam_date'
  }
};
const SOURCE_SIGNATURE_MATCH_THRESHOLD = 0.8;

const HEIGHT_UNIT_BY_SOURCE = {};
const WEIGHT_UNIT_BY_SOURCE = {};
const DEFAULT_HEIGHT_UNIT = 'cm';
const DEFAULT_WEIGHT_UNIT = 'kg';

const PLAUSIBLE = {
  age: [0, 120], height_cm: [40, 230], weight_kg: [2, 300], bmi: [10, 60],
  blood_sugar_mgdl: [30, 600], blood_pressure_systolic: [60, 260],
  blood_pressure_diastolic: [30, 160], cholesterol_mgdl: [50, 600]
};
const OUTLIER_COLUMNS = Object.keys(PLAUSIBLE);

const PLAUSIBLE_YEAR_RANGE = [2000, 2027];
const HIJRI_YEAR_RANGE = [1350, 1460];
const BIRTH_DATE_YEAR_RANGE = [1900, PLAUSIBLE_YEAR_RANGE[1]];

const MISSING_TOKENS = new Set(['', 'na', 'n/a', 'null', 'none', '-', '--', 'nan', 'unknown',
                                'غير معروف', 'not answered']);
const NUMERIC_FIELDS = ['age', 'height_cm', 'weight_kg', 'bmi', 'blood_sugar_mgdl',
                        'blood_pressure_systolic', 'blood_pressure_diastolic', 'phone',
                        'cholesterol_mgdl', 'family_size'];
const ARABIC_NORMALIZE_COLUMNS = ['full_name', 'location_name', 'practitioner_name'];

const _GENDER_MAP_RAW = {
  male: 'male', m: 'male', 'ذكر': 'male',
  female: 'female', f: 'female', 'انثى': 'female', 'أنثى': 'female'
};
const DEFAULT_GENDER_FILL_VALUE = 'Unknown';
const KNOWN_SENTINEL_PHONES = new Set([500000000, 555555555]);
const AGE_GROUP_BINS = [0, 12, 18, 30, 45, 60, 120];
const AGE_GROUP_LABELS = ['0-12', '13-18', '19-30', '31-45', '46-60', '60+'];
const BMI_CATEGORY_BINS = [[18.5, 'Underweight'], [25, 'Normal'], [30, 'Overweight']];

/* BMI is stored to this many decimals in the database/dashboard (the
   existing data uses 2, e.g. 30.11). null = keep full precision. */
const BMI_STORE_DECIMALS = 2;

const CITY_REGISTRY = {
  'Riyadh': ['Riyadh', 'الرياض', 'رياض'],
  'Jeddah': ['Jeddah', 'Jiddah', 'جدة', 'جده'],
  'Mecca': ['Mecca', 'Makkah', 'مكة', 'مكه', 'مكة المكرمة'],
  'Medina': ['Medina', 'Madinah', 'المدينة', 'المدينة المنورة', 'مدينة'],
  'Dammam': ['Dammam', 'الدمام', 'دمام'],
  'Khobar': ['Khobar', 'Al Khobar', 'Al-Khobar', 'الخبر', 'خبر'],
  'Dhahran': ['Dhahran', 'الظهران', 'ظهران'],
  'Taif': ['Taif', 'Al Taif', 'الطائف', 'طائف'],
  'Abha': ['Abha', 'أبها', 'ابها'],
  'Jubail': ['Jubail', 'Al Jubail', 'الجبيل', 'جبيل'],
  'Qatif': ['Qatif', 'Al Qatif', 'القطيف', 'قطيف'],
  'Yanbu': ['Yanbu', 'ينبع'],
  'Najran': ['Najran', 'نجران'],
  'Hail': ['Hail', "Ha'il", 'حائل', 'حايل'],
  'Tabuk': ['Tabuk', 'تبوك'],
  'Buraidah': ['Buraidah', 'Buraydah', 'بريدة', 'بريده'],
  'Unaizah': ['Unaizah', 'Unayzah', 'عنيزة', 'عنيزه'],
  'Khamis Mushait': ['Khamis Mushait', 'خميس مشيط'],
  'Jazan': ['Jazan', 'Jizan', 'جازان', 'جيزان'],
  'Al Ahsa': ['Al Ahsa', 'Al-Ahsa', 'Hofuf', 'الأحساء', 'الاحساء', 'هفوف', 'الهفوف'],
  'Arar': ['Arar', 'عرعر'],
  'Sakaka': ['Sakaka', 'سكاكا'],
  'Al Bahah': ['Al Bahah', 'Al-Baha', 'الباحة', 'الباحه'],
  'Al Kharj': ['Al Kharj', 'الخرج'],
  'Rabigh': ['Rabigh', 'رابغ'],
  'Al Majmaah': ['Al Majmaah', 'المجمعة', 'المجمعه'],
  'Sabya': ['Sabya', 'صبيا'],
  'Qurayyat': ['Qurayyat', 'القريات'],
  'Duba': ['Duba', 'Dhiba', 'ضباء', 'ضبا']
};

/* ---------------------------------------------------------------------------
   2. UTILS  (utils.py)
--------------------------------------------------------------------------- */
function isMissing(v){
  return v === null || v === undefined || (typeof v === 'number' && isNaN(v));
}

/* utils.normalize_arabic_letters: ا/أ/إ/آ -> ا,  ى -> ي,  ة -> ه */
function normalizeArabicLetters(text){
  if(isMissing(text)) return text;
  return String(text).replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه');
}

function normalizeUnicodeWhitespace(text){
  if(isMissing(text)) return text;
  return String(text).trim().normalize('NFKC');
}

/* utils.normalize_col_name */
function normalizeColName(col){
  let s = String(col).trim().normalize('NFKC');
  s = normalizeArabicLetters(s);
  s = s.replace(/[()\[\]]/g, '');
  s = s.toLowerCase();
  s = s.replace(/[\s\-\/]+/g, '_');
  s = s.replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  return s;
}

/* Python's float()/\d accept Arabic-Indic digits; JS Number() does not. */
function toAsciiDigits(s){
  return String(s).replace(/[\u0660-\u0669]/g, c => String(c.charCodeAt(0) - 0x0660))
                  .replace(/[\u06F0-\u06F9]/g, c => String(c.charCodeAt(0) - 0x06F0));
}

/* utils.coerce_numeric: strip units/letters, ',' -> '.', more than one '.'
   is unresolvable garbage -> null (never throws). */
function coerceNumeric(v){
  if(isMissing(v)) return null;
  if(typeof v === 'number') return v;
  if(typeof v === 'boolean') return v ? 1 : 0;
  let s = toAsciiDigits(String(v).trim());
  s = s.replace(/[^\d.\-,]/g, '');
  s = s.replace(/,/g, '.');
  if((s.match(/\./g) || []).length > 1) return null;
  if(s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/* utils.split_bp_reading: '122:91' -> [122, 91]; '130' -> [130, null] */
function splitBpReading(v){
  if(isMissing(v)) return [null, null];
  const s = toAsciiDigits(String(v).trim());
  const m = s.match(/^(\d+)\s*[:\/\-]\s*(\d+)$/);
  if(m) return [parseFloat(m[1]), parseFloat(m[2])];
  return [coerceNumeric(s), null];
}

/* ----- Hijri (Umm al-Qura) -------------------------------------------------
   Month lengths for Hijri 1343-01 .. 1500-12, one char per month
   (char + 28 = days). Identical data to the `hijridate` package. */
const UQ_FIRST_YEAR = 1343, UQ_LAST_YEAR = 1500;
const UQ_BASE_RJD = 23999;                       // RJD of 1 Muharram 1343
const UQ_MONTH_LENGTHS = '212212220222112121212121212131202212112212211221112212212211212121221130212121222032121211212212212121112212212121212121212212122112121212212121212121212212112121221121212121212122221211211221222121121121212121212122212121212121212121212121212121212122212121202221212121212122212121212121212121212121212121212122212121221221212121212121212112121222121212112122121212121212212121221122212121211221121122212121211212122122212121212121121212121212212121212121212212112121212212211212121221212121212121212121212211212221221121212122112121212122122121212121212121212122212121221211212121212122112121212122212111212122212121211221212212112121212221211212121221212121212121221212121212121221221211212122121212112121222121211212122212121121122122212112112212212121212121212212121212121212212121211212212212121121212221212112121221221211211221222121121122122122112112122212121211212212212121211212212122121211212122212121121212212212121121222212112111222212211211122212212121121212212212112121212212122121121212212212112121221221211211222122121121122122122112121212122121212112122212121211212212212121121212212211212121212212121212121212212211212112212221121121212221212112121222121211212122122121121212122121212121212122121221121212122212112112122212211211212221212121121221221212112121221221212112121221221211212121222121121212122211212121122212121212112212122121211212122212121121122122212112112212221211211221221212121122121221212121212121212212121121221221212112121222121211211222212121121212212212112121212212121212112212212211211221212221121121221221212121121221212212112121221221211212121222121121121222122112112122122211211212212212121121212212122112121212122122121121212212212112112212221211211221221221121122121222112121212122121212112122122121211212122212121121212212212112121212212122112121212212211212112212221121121212221212112121222121211212122122112121212122121212121212121221221121121222';
const UQ_STARTS = (function(){
  const out = [UQ_BASE_RJD];
  for(let i = 0; i < UQ_MONTH_LENGTHS.length; i++){
    out.push(out[i] + 28 + (UQ_MONTH_LENGTHS.charCodeAt(i) - 48));
  }
  return out;
})();

function jdnToGregorian(jdn){
  let l = jdn + 68569;
  const n = Math.floor((4 * l) / 146097);
  l = l - Math.floor((146097 * n + 3) / 4);
  const i = Math.floor((4000 * (l + 1)) / 1461001);
  l = l - Math.floor((1461 * i) / 4) + 31;
  const j = Math.floor((80 * l) / 2447);
  const d = l - Math.floor((2447 * j) / 80);
  l = Math.floor(j / 11);
  return { year: 100 * (n - 49) + i + l, month: j + 2 - 12 * l, day: d };
}

/* utils.convert_hijri_string_to_gregorian -- null if the date is invalid */
function convertHijriToGregorian(day, month, year){
  if(year < UQ_FIRST_YEAR || year > UQ_LAST_YEAR) return null;
  if(month < 1 || month > 12 || day < 1) return null;
  const idx = (year - UQ_FIRST_YEAR) * 12 + (month - 1);
  const len = UQ_STARTS[idx + 1] - UQ_STARTS[idx];
  if(day > len) return null;
  return jdnToGregorian(UQ_STARTS[idx] + day - 1 + 2400000);
}

/* ----- mixed-format date parsing (utils.parse_mixed_date) ---------------- */
const pad2 = n => String(n).padStart(2, '0');
const isoFrom = (y, m, d) => String(y).padStart(4, '0') + '-' + pad2(m) + '-' + pad2(d);
const inRange = (y, r) => y >= r[0] && y <= r[1];
function daysInMonth(y, m){
  if(m === 2) return ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].indexOf(m) >= 0 ? 30 : 31;
}
const validYMD = (y, m, d) => m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);

function excelSerialToIso(serial, yearRange){
  const days = Math.trunc(serial);
  const dt = new Date(Date.UTC(1899, 11, 30) + days * 86400000);
  if(isNaN(dt.getTime())) return null;
  const y = dt.getUTCFullYear();
  return inRange(y, yearRange) ? isoFrom(y, dt.getUTCMonth() + 1, dt.getUTCDate()) : null;
}

/* Returns ISO 'YYYY-MM-DD' or null. Side-channel `ctx` collects
   unparseable raw values and Hijri conversions for the report. */
function parseMixedDateOne(v, yearRange, ctx){
  if(isMissing(v)) return null;
  const fail = () => { ctx.unparseable.push(v); return null; };

  if(v instanceof Date){
    if(isNaN(v.getTime())) return fail();
    const y = v.getFullYear();
    return inRange(y, yearRange) ? isoFrom(y, v.getMonth() + 1, v.getDate()) : fail();
  }
  if(typeof v === 'number'){                       // Excel serial
    return excelSerialToIso(v, yearRange) || fail();
  }

  const s = toAsciiDigits(String(v).trim());

  // Y-M-D / Y/M/D (optionally followed by a time part)
  let m = s.match(/^(\d{4})[\-\/.](\d{1,2})[\-\/.](\d{1,2})(?:[T\s].*)?$/);
  if(m){
    const y = +m[1], mo = +m[2], d = +m[3];
    if(inRange(y, yearRange) && validYMD(y, mo, d)) return isoFrom(y, mo, d);
    return fail();
  }

  // D/M/Y or M/D/Y with a 4-digit year (day-first tried first, like Python)
  m = s.match(/^(\d{1,2})[\-\/.](\d{1,2})[\-\/.](\d{4})(?:[T\s].*)?$/);
  if(m){
    const p1 = +m[1], p2 = +m[2], y = +m[3];
    if(inRange(y, yearRange)){
      if(validYMD(y, p2, p1)) return isoFrom(y, p2, p1);
      if(validYMD(y, p1, p2)) return isoFrom(y, p1, p2);
    }
  }

  // Hijri-range year in a D/M/Y string (only '/' or '-' separators, like Python)
  m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{3,4})$/);
  if(m){
    const d = +m[1], mo = +m[2], y = +m[3];
    if(inRange(y, HIJRI_YEAR_RANGE)){
      const g = convertHijriToGregorian(d, mo, y);
      if(g && inRange(g.year, yearRange)){
        const out = isoFrom(g.year, g.month, g.day);
        ctx.hijri.push([s, out]);
        return out;
      }
    }
  }

  // D/M/YY (two-digit year, dateutil-style pivot within ~50 years of today)
  m = s.match(/^(\d{1,2})[\-\/.](\d{1,2})[\-\/.](\d{2})$/);
  if(m){
    const p1 = +m[1], p2 = +m[2], yy = +m[3];
    const thisYear = new Date().getFullYear();
    let y = 2000 + yy; if(y > thisYear + 50) y -= 100;
    if(inRange(y, yearRange)){
      if(validYMD(y, p2, p1)) return isoFrom(y, p2, p1);
      if(validYMD(y, p1, p2)) return isoFrom(y, p1, p2);
    }
    return fail();
  }

  // A bare 5-digit integer in a text (CSV) cell = Excel serial. pandas would
  // have read the same all-numeric column as integers and taken this path.
  if(/^\d{5}$/.test(s)){
    const out = excelSerialToIso(Number(s), yearRange);
    return out || fail();
  }

  // Textual month names ("26 Jul 2026", "July 26, 2026")
  if(/[A-Za-z]{3}/.test(s)){
    const t = Date.parse(s);
    if(!isNaN(t)){
      const dt = new Date(t);
      const y = dt.getFullYear();
      if(inRange(y, yearRange)) return isoFrom(y, dt.getMonth() + 1, dt.getDate());
    }
  }
  return fail();
}

/* ---------------------------------------------------------------------------
   3. COLUMN MAPPING
--------------------------------------------------------------------------- */
const ALIAS_LOOKUP = (function(){
  const lookup = {};
  Object.keys(COLUMN_ALIASES).forEach(std => {
    COLUMN_ALIASES[std].forEach(a => { lookup[normalizeColName(a)] = std; });
  });
  return lookup;
})();

const GENDER_MAP = (function(){
  const out = {};
  Object.keys(_GENDER_MAP_RAW).forEach(k => { out[normalizeArabicLetters(k)] = _GENDER_MAP_RAW[k]; });
  return out;
})();

function validateInput(rows){
  if(!Array.isArray(rows)) throw new TypeError('preprocess requires an array of row objects.');
  if(rows.length === 0) throw new Error('Input has no rows.');
}

/* preprocessing.resolve_source_id: exact registry key, else best column-
   signature match >= 80 %, else null. */
function resolveSourceId(columns, sourceId){
  if(sourceId && Object.prototype.hasOwnProperty.call(SOURCE_REGISTRY, sourceId)) return sourceId;
  const cols = new Set(columns);
  let bestId = null, bestScore = 0;
  Object.keys(SOURCE_REGISTRY).forEach(regId => {
    const regCols = Object.keys(SOURCE_REGISTRY[regId]);
    if(!regCols.length) return;
    const score = regCols.filter(c => cols.has(c)).length / regCols.length;
    if(score > bestScore){ bestId = regId; bestScore = score; }
  });
  return bestScore >= SOURCE_SIGNATURE_MATCH_THRESHOLD ? bestId : null;
}

function unionColumns(rows, ignore){
  const skip = new Set(ignore || []);
  const seen = new Set();
  const out = [];
  for(let i = 0; i < rows.length; i++){
    const r = rows[i];
    for(const k in r){
      if(Object.prototype.hasOwnProperty.call(r, k) && !seen.has(k)){
        seen.add(k);
        if(!skip.has(k)) out.push(k);
      }
    }
  }
  return out;
}

/* preprocessing.map_columns. Priority: explicit rename_map > SOURCE_REGISTRY
   (resolved by column signature) > generic COLUMN_ALIASES. A null target
   drops the column on purpose. If two raw columns resolve to the same
   standard field the first one wins and the other is reported (Python
   would silently create duplicate columns here). */
function mapColumns(rawRows, rawColumns, sourceId, renameMap, report){
  const resolved = resolveSourceId(rawColumns, sourceId);
  const explicit = Object.assign({}, resolved ? SOURCE_REGISTRY[resolved] : {}, renameMap || {});

  const dropped = [], plan = [], unmatched = [], duplicates = [], renames = {};
  const claimed = new Set();

  // pass 1: explicit renames and columns already named like a standard field
  const pending = [];
  rawColumns.forEach(col => {
    if(Object.prototype.hasOwnProperty.call(explicit, col)){
      if(explicit[col] === null){ dropped.push(col); return; }
      const target = explicit[col];
      if(claimed.has(target)){ duplicates.push(col); return; }
      claimed.add(target); plan.push([col, target]); if(col !== target) renames[col] = target;
      return;
    }
    if(STANDARD_SCHEMA.indexOf(col) >= 0){
      if(claimed.has(col)){ duplicates.push(col); return; }
      claimed.add(col); plan.push([col, col]);
      return;
    }
    pending.push(col);
  });
  // pass 2: generic alias lookup for everything else
  pending.forEach(col => {
    const norm = normalizeColName(col);
    const target = Object.prototype.hasOwnProperty.call(ALIAS_LOOKUP, norm) ? ALIAS_LOOKUP[norm] : null;
    if(target === null){ unmatched.push(col); return; }
    if(claimed.has(target)){ duplicates.push(col); return; }
    claimed.add(target); plan.push([col, target]); renames[col] = target;
  });

  const n = rawRows.length, np = plan.length;
  const rows = new Array(n);
  for(let i = 0; i < n; i++){
    const src = rawRows[i], o = {};
    for(let j = 0; j < np; j++){
      const v = src[plan[j][0]];
      o[plan[j][1]] = v === undefined ? null : v;
    }
    rows[i] = o;
  }
  const columns = new Set(plan.map(p => p[1]));

  report.source_id_passed_in = sourceId || null;
  report.source_id_resolved = resolved;
  report.dropped_source_native_columns = dropped;
  report.column_renames = renames;
  report.unmatched_columns = unmatched;
  report.duplicate_target_columns_ignored = duplicates;
  return { rows, columns };
}

/* ---------------------------------------------------------------------------
   4. VALIDATION
--------------------------------------------------------------------------- */
function validateRequiredColumns(columns, required){
  const missing = (required || []).filter(f => !columns.has(f));
  if(missing.length){
    const err = new Error(
      'Required standardized column(s) missing after column mapping: ' + missing.join(', ') +
      '. Present columns: ' + Array.from(columns).join(', ') + '.');
    err.code = 'MISSING_REQUIRED_COLUMNS';
    err.missing = missing;
    err.present = Array.from(columns);
    throw err;
  }
}

/* ---------------------------------------------------------------------------
   5. MISSING VALUES / DTYPES
--------------------------------------------------------------------------- */
function standardizeMissing(rows, columns, report){
  const cols = Array.from(columns);
  let converted = 0;
  for(let i = 0; i < rows.length; i++){
    const r = rows[i];
    for(let j = 0; j < cols.length; j++){
      const v = r[cols[j]];
      if(typeof v === 'string'){
        if(MISSING_TOKENS.has(v.trim().toLowerCase())){ r[cols[j]] = null; converted++; }
      } else if(isMissing(v)){
        r[cols[j]] = null;
      }
    }
  }
  report.missing_tokens_converted = converted;
}

function standardizeDtypes(rows, columns, report){
  const changes = [];

  if(columns.has('blood_pressure_raw')){
    rows.forEach(r => {
      const sd = splitBpReading(r.blood_pressure_raw);
      r.blood_pressure_systolic = sd[0]; r.blood_pressure_diastolic = sd[1];
      delete r.blood_pressure_raw;
    });
    columns.delete('blood_pressure_raw');
    columns.add('blood_pressure_systolic'); columns.add('blood_pressure_diastolic');
    changes.push('blood_pressure_raw -> systolic/diastolic split');
  }

  // Keep the phone exactly as typed (leading zero included) for storage;
  // the numeric value is what duplicate/sentinel logic uses, as in Python.
  if(columns.has('phone')){
    rows.forEach(r => { r._phone_text = isMissing(r.phone) ? '' : String(r.phone).trim(); });
  }

  NUMERIC_FIELDS.forEach(f => {
    if(!columns.has(f)) return;
    rows.forEach(r => { r[f] = coerceNumeric(r[f]); });
    changes.push(f);
  });

  ['exam_date', 'birth_date'].forEach(col => {
    if(!columns.has(col)) return;
    const yr = col === 'birth_date' ? BIRTH_DATE_YEAR_RANGE : PLAUSIBLE_YEAR_RANGE;
    const ctx = { unparseable: [], hijri: [] };
    rows.forEach(r => { r[col] = parseMixedDateOne(r[col], yr, ctx); });
    changes.push(col);
    if(ctx.hijri.length){
      report[col + '_hijri_converted'] = {
        count: ctx.hijri.length,
        samples: ctx.hijri.slice(0, 10).map(p => p[0] + ' -> ' + p[1])
      };
    }
    if(ctx.unparseable.length){
      report[col + '_flagged_raw_values'] = {
        count: ctx.unparseable.length,
        samples: ctx.unparseable.slice(0, 10).map(String),
        reason: 'year outside plausible range and not a recognizable Hijri date either -- set to missing rather than guessed'
      };
    }
  });

  ['gender', 'full_name'].forEach(c => {
    if(!columns.has(c)) return;
    rows.forEach(r => { r[c] = isMissing(r[c]) ? null : String(r[c]).trim(); });
  });

  if(changes.length) report.dtype_conversions = changes;
}

/* ---------------------------------------------------------------------------
   5B. AGE FROM BIRTH DATE
--------------------------------------------------------------------------- */
function calculateAgeFromBirthDate(rows, columns, report){
  if(!columns.has('age')){ columns.add('age'); rows.forEach(r => { r.age = null; }); }
  if(!columns.has('birth_date') || !columns.has('exam_date')){
    report.age_summary = {
      note: 'birth_date and/or exam_date not available; age not calculated, raw reported age (if any) kept as-is'
    };
    return;
  }
  let calcN = 0, fallbackN = 0, stillMissing = 0, inverted = 0, gt1 = 0;
  rows.forEach(r => {
    const bd = r.birth_date, ed = r.exam_date, raw = r.age;
    let calc = null;
    if(bd && ed){
      if(bd > ed){ inverted++; }
      else {
        const by = +bd.slice(0, 4), bm = +bd.slice(5, 7), bdy = +bd.slice(8, 10);
        const ey = +ed.slice(0, 4), em = +ed.slice(5, 7), edy = +ed.slice(8, 10);
        const occurred = em > bm || (em === bm && edy >= bdy);
        calc = ey - by - (occurred ? 0 : 1);
      }
    }
    if(raw !== null && calc !== null){
      const diff = Math.abs(raw - calc);
      r.age_reported_vs_calculated_diff = diff;
      if(diff > 1) gt1++;
    } else {
      r.age_reported_vs_calculated_diff = null;
    }
    if(calc !== null){ r.age = calc; calcN++; }
    else if(raw !== null){ fallbackN++; }
    if(r.age === null) stillMissing++;
  });
  columns.add('age_reported_vs_calculated_diff');
  report.age_summary = {
    calculated_from_birth_date: calcN,
    fallback_to_raw_reported_age: fallbackN,
    still_missing_age: stillMissing,
    birth_date_after_exam_date_flagged: inverted,
    reported_vs_calculated_flagged_diff_gt_1yr: gt1
  };
}

/* ---------------------------------------------------------------------------
   6. CATEGORICAL NORMALIZATION
--------------------------------------------------------------------------- */
function normalizeCategoricals(rows, columns, report){
  const changes = {};
  if(columns.has('gender')){
    const unmapped = new Set();
    rows.forEach(r => {
      const g = r.gender;
      if(g === null) return;
      const norm = normalizeArabicLetters(String(g).trim().toLowerCase());
      const mapped = Object.prototype.hasOwnProperty.call(GENDER_MAP, norm) ? GENDER_MAP[norm] : null;
      if(mapped === null){ if(norm) unmapped.add(g); } else { r.gender = mapped; }
    });
    if(unmapped.size) report.unmapped_gender_values = Array.from(unmapped).sort();
    changes.gender = 'arabic letter-form normalization + mapped to male/female where unambiguous';
  }
  if(columns.has('location_name')){
    rows.forEach(r => { if(r.location_name !== null) r.location_name = normalizeUnicodeWhitespace(r.location_name); });
    changes.location_name = 'whitespace/unicode normalization';
  }
  const counts = {};
  ARABIC_NORMALIZE_COLUMNS.forEach(col => {
    if(!columns.has(col)) return;
    let n = 0;
    rows.forEach(r => {
      const before = r[col];
      if(before === null) return;
      const after = normalizeArabicLetters(before);
      if(after !== String(before)) n++;
      r[col] = after;
    });
    if(n) counts[col] = n;
  });
  if(columns.has('skin_type')){
    const unmapped = new Set();
    rows.forEach(r => {
      if(r.skin_type === null) return;
      const m = normalizeSkinType(r.skin_type);
      if(m === null){ unmapped.add(String(r.skin_type)); r.skin_type = null; } else r.skin_type = m;
    });
    if(unmapped.size) report.unmapped_skin_type_values = Array.from(unmapped).sort();
    changes.skin_type = 'mapped to Combination / Oily / Dry / Sensitive';
  }
  if(columns.has('has_children')){
    const unmapped = new Set();
    rows.forEach(r => {
      if(r.has_children === null) return;
      const m = normalizeYesNo(r.has_children);
      if(m === null){ unmapped.add(String(r.has_children)); r.has_children = null; } else r.has_children = m;
    });
    if(unmapped.size) report.unmapped_has_children_values = Array.from(unmapped).sort();
    changes.has_children = 'mapped to Yes / No (a number of children > 0 = Yes, 0 = No)';
  }
  if(Object.keys(changes).length) report.categorical_normalizations = changes;
  if(Object.keys(counts).length) report.arabic_letter_normalizations = counts;
}

/* Skin type -> one of the four filter values (English or Arabic input). */
const SKIN_TYPE_MAP = {
  combination:'Combination', mixed:'Combination', 'مختلطه':'Combination', 'مختلط':'Combination',
  oily:'Oily', 'دهنيه':'Oily', 'دهني':'Oily',
  dry:'Dry', 'جافه':'Dry', 'جاف':'Dry',
  sensitive:'Sensitive', 'حساسه':'Sensitive', 'حساس':'Sensitive'
};
function normalizeSkinType(v){
  const k = normalizeArabicLetters(String(v).trim().toLowerCase());
  return Object.prototype.hasOwnProperty.call(SKIN_TYPE_MAP, k) ? SKIN_TYPE_MAP[k] : null;
}
/* Yes/No answers (English or Arabic). A number is read as "how many children". */
function normalizeYesNo(v){
  const k = normalizeArabicLetters(toAsciiDigits(String(v)).trim().toLowerCase());
  if(['yes','y','true','1','نعم','ايوه'].includes(k)) return 'Yes';
  if(['no','n','false','لا','لايوجد','لا يوجد'].includes(k)) return 'No';
  if(/^\d+$/.test(k)) return Number(k) > 0 ? 'Yes' : 'No';
  return null;
}

/* ---------------------------------------------------------------------------
   6B. LOCATION SPLIT  ->  city / neighborhood / venue_name
--------------------------------------------------------------------------- */
const ARABIC_CHAR_RE = /[\u0600-\u06FF]/;
const normForMatch = s => normalizeArabicLetters(String(s)).trim().toLowerCase();

const KNOWN_CITIES = new Set();
const CITY_CANONICAL_BY_VARIANT = (function(){
  const pairs = [];
  Object.keys(CITY_REGISTRY).forEach(canonical => {
    CITY_REGISTRY[canonical].forEach(v => {
      const nv = normForMatch(v);
      KNOWN_CITIES.add(nv);
      pairs.push([nv, canonical]);
    });
  });
  pairs.sort((a, b) => b[0].length - a[0].length);   // longest variant first (stable)
  const m = new Map();
  pairs.forEach(p => m.set(p[0], p[1]));
  return m;
})();

function findEmbeddedCity(normText){
  const hits = new Set();
  CITY_CANONICAL_BY_VARIANT.forEach((canonical, variant) => {
    if(variant && normText.indexOf(variant) >= 0) hits.add(canonical);
  });
  return hits.size === 1 ? hits.values().next().value : null;
}

function isNeighborhoodSegment(seg){
  const s = seg.trim();
  if(s.startsWith('حي') && (s.length === 2 || s[2] === ' ')) return true;
  return s.toLowerCase().replace(/\s+$/, '').endsWith('district');
}

/* preprocessing.split_location_name -> _resolve(). Returns
   [city, neighborhood, venue, tag, secondaryDropped]; null = missing. */
function resolveLocation(value){
  if(value === null || value === undefined) return [null, null, null, 'missing', 0];
  const parts = String(value).split(' - ').map(p => p.trim()).filter(Boolean);
  if(!parts.length) return [null, null, null, 'missing', 0];

  if(parts.length === 1){
    const embedded = findEmbeddedCity(normForMatch(parts[0]));
    if(embedded) return [embedded, null, parts[0], 'city_embedded_no_delimiter', 0];
    return [null, null, parts[0], 'no_delimiter', 0];
  }

  const matches = [];
  parts.forEach((p, i) => { if(KNOWN_CITIES.has(normForMatch(p))) matches.push(i); });
  let city, remaining, tag;
  if(matches.length === 1){
    city = parts[matches[0]];
    remaining = parts.filter((_, i) => i !== matches[0]);
    tag = 'resolved';
  } else if(matches.length === 0){
    const candRemaining = parts.slice(1);
    const candNb = candRemaining.filter(p => isNeighborhoodSegment(p)).length;
    if(candRemaining.length && candNb < candRemaining.length){
      city = parts[0]; remaining = candRemaining; tag = 'city_via_positional_fallback';
    } else {
      city = null; remaining = parts; tag = 'city_absent_no_lexicon_match';
    }
  } else {
    city = null; remaining = parts; tag = 'ambiguous_multiple_city_candidates';
  }

  const nbIdx = [];
  remaining.forEach((p, i) => { if(isNeighborhoodSegment(p)) nbIdx.push(i); });
  const neighborhood = nbIdx.length ? remaining[nbIdx[0]] : null;
  const secondary = Math.max(nbIdx.length - 1, 0);
  const venueParts = remaining.filter((_, i) => nbIdx.indexOf(i) < 0);
  const venue = venueParts.length ? venueParts.join(' - ').trim() || null : null;
  return [city, neighborhood, venue, tag, secondary];
}

function splitLocationName(rows, columns, report){
  if(!columns.has('location_name')){
    report.location_split = { note: 'no location_name column in this source; nothing split' };
    return;
  }
  const cache = new Map();
  const tags = {};
  let secondaryTotal = 0;
  const hadCity = columns.has('city'), hadNb = columns.has('neighborhood');
  rows.forEach(r => {
    const key = r.location_name === null ? '\u0000null' : r.location_name;
    let res = cache.get(key);
    if(!res){ res = resolveLocation(r.location_name); cache.set(key, res); }
    tags[res[3]] = (tags[res[3]] || 0) + 1;
    secondaryTotal += res[4];
    r.venue_name = res[2];
    // A city/neighborhood supplied directly by the source is authoritative;
    // the derived value only backfills where it is genuinely missing.
    r.city = (hadCity && r.city !== null) ? r.city : res[0];
    r.neighborhood = (hadNb && r.neighborhood !== null) ? r.neighborhood : res[1];
  });
  columns.add('venue_name'); columns.add('city'); columns.add('neighborhood');
  report.location_split = {
    resolved_city_via_lexicon: tags.resolved || 0,
    city_via_positional_fallback_not_lexicon: tags.city_via_positional_fallback || 0,
    city_absent_no_lexicon_match: tags.city_absent_no_lexicon_match || 0,
    ambiguous_multiple_city_candidates: tags.ambiguous_multiple_city_candidates || 0,
    no_delimiter_single_segment: tags.no_delimiter || 0,
    city_recovered_embedded_no_delimiter: tags.city_embedded_no_delimiter || 0,
    missing_location_name: tags.missing || 0,
    neighborhood_secondary_segments_dropped: secondaryTotal
  };
}

/* Standalone helper for the dashboard filters: splits ONE location string
   with exactly the same logic. */
function splitLocationString(raw){
  const normalized = normalizeArabicLetters(normalizeUnicodeWhitespace(raw));
  const r = resolveLocation(normalized === undefined ? null : normalized);
  return { city: r[0], neighborhood: r[1], venue: r[2] };
}

function fillMissingGender(rows, columns, report, fillValue){
  if(!columns.has('gender')){
    report.gender_missing_filled = { note: 'no gender column in this source; nothing filled', count: 0 };
    return;
  }
  let n = 0;
  rows.forEach(r => { if(r.gender === null){ r.gender = fillValue; n++; } });
  report.gender_missing_filled = { fill_value: fillValue, count: n };
}

/* ---------------------------------------------------------------------------
   7. UNITS
--------------------------------------------------------------------------- */
function toCm(v, unit){
  if(v === null) return null;
  if(unit === 'cm') return v;
  if(unit === 'm') return v * 100;
  if(unit === 'in') return v * 2.54;
  throw new Error('Unknown height unit: ' + unit);
}
function toKg(v, unit){
  if(v === null) return null;
  if(unit === 'kg') return v;
  if(unit === 'lb') return v * 0.453592;
  throw new Error('Unknown weight unit: ' + unit);
}
function standardizeUnits(rows, columns, sourceId, report){
  const h = HEIGHT_UNIT_BY_SOURCE[sourceId] || DEFAULT_HEIGHT_UNIT;
  const w = WEIGHT_UNIT_BY_SOURCE[sourceId] || DEFAULT_WEIGHT_UNIT;
  rows.forEach(r => {
    if(columns.has('height_cm')) r.height_cm = toCm(r.height_cm, h);
    if(columns.has('weight_kg')) r.weight_kg = toKg(r.weight_kg, w);
  });
  report.unit_assumptions = { height_unit: h, weight_unit: w };
}

/* ---------------------------------------------------------------------------
   8. FLAGS  (flag only -- never delete)
--------------------------------------------------------------------------- */
function flagOutOfRangeValues(rows, columns, report){
  const flags = {};
  Object.keys(PLAUSIBLE).forEach(field => {
    if(!columns.has(field)) return;
    const lo = PLAUSIBLE[field][0], hi = PLAUSIBLE[field][1];
    let n = 0;
    rows.forEach(r => { const v = r[field]; if(v !== null && (v < lo || v > hi)) n++; });
    if(n) flags[field] = n;
  });
  report.validation_flags = flags;
}

function flagKnownSentinelPhones(rows, columns, report){
  if(!columns.has('phone')) return;
  let n = 0;
  rows.forEach(r => {
    r._phone_sentinel = r.phone !== null && KNOWN_SENTINEL_PHONES.has(r.phone);
    if(r._phone_sentinel) n++;
  });
  if(n) report.sentinel_phone_values_flagged = n;
}

/* ---------------------------------------------------------------------------
   9. HEIGHT / WEIGHT SWAP
--------------------------------------------------------------------------- */
const between = (v, lo, hi) => v >= lo && v <= hi;
function fixHeightWeightSwap(rows, columns, report){
  if(!columns.has('height_cm') || !columns.has('weight_kg')) return;
  const bmiLo = PLAUSIBLE.bmi[0], bmiHi = PLAUSIBLE.bmi[1];
  const hLo = PLAUSIBLE.height_cm[0], hHi = PLAUSIBLE.height_cm[1];
  const wLo = PLAUSIBLE.weight_kg[0], wHi = PLAUSIBLE.weight_kg[1];
  let swapped = 0, notClean = 0;
  rows.forEach(r => {
    const h = r.height_cm, w = r.weight_kg;
    if(h === null || w === null || !(h > 0) || !(w > 0)) return;
    const orig = w / Math.pow(h / 100, 2);
    if(!(orig < bmiLo || orig > bmiHi)) return;                       // BMI plausible as entered
    const swappedBmi = h / Math.pow(w / 100, 2);
    const clean = between(w, hLo, hHi) && between(h, wLo, wHi) && between(swappedBmi, bmiLo, bmiHi);
    if(clean){ r.height_cm = w; r.weight_kg = h; swapped++; }
    else notClean++;
  });
  if(swapped) report.height_weight_swaps_fixed = swapped;
  if(notClean) report.implausible_bmi_not_a_clean_swap = notClean;
}

/* ---------------------------------------------------------------------------
   10. BMI  (calculated from height/weight is authoritative)
--------------------------------------------------------------------------- */
function calculateBmiFromHeightWeight(rows, columns, report){
  if(!columns.has('bmi')){ columns.add('bmi'); rows.forEach(r => { r.bmi = null; }); }
  if(!columns.has('height_cm') || !columns.has('weight_kg')){
    report.bmi_summary = { note: 'height/weight not both available; no BMI possible' };
    return;
  }
  let calcN = 0, fallbackN = 0, still = 0, invalidHw = 0, overridden = 0;
  rows.forEach(r => {
    const h = r.height_cm, w = r.weight_kg, raw = r.bmi;
    const valid = h !== null && w !== null && h > 0 && w > 0;
    const calc = valid ? w / Math.pow(h / 100, 2) : null;
    if(raw !== null && valid){
      const diff = Math.abs(raw - calc);
      r.bmi_reported_vs_calculated_diff = diff;
      if(diff > 0.5) overridden++;
    } else {
      r.bmi_reported_vs_calculated_diff = null;
    }
    r.bmi = valid ? calc : raw;
    if(valid) calcN++; else if(raw !== null) fallbackN++;
    if(r.bmi === null){ still++; if(!valid && (h !== null || w !== null)) invalidHw++; }
  });
  columns.add('bmi_reported_vs_calculated_diff');
  report.bmi_summary = {
    calculated_from_height_weight: calcN,
    fallback_to_raw_reported_bmi: fallbackN,
    still_missing_bmi: still,
    bmi_not_calculable_invalid_height_or_weight: invalidHw,
    reported_bmi_overridden_by_calculated_diff_gt_0_5: overridden
  };
}

/* ---------------------------------------------------------------------------
   11. PER-SOURCE PIPELINE
--------------------------------------------------------------------------- */
function standardizeSource(rawRows, opts){
  opts = opts || {};
  const report = opts.report || {};
  validateInput(rawRows);
  const sourceId = opts.sourceId || null;
  const required = opts.requiredFields === undefined ? DEFAULT_REQUIRED_FIELDS : opts.requiredFields;

  report.source_id = sourceId;
  report.rows_in = rawRows.length;
  const rawColumns = unionColumns(rawRows, opts.ignoreColumns);
  report.columns_in = rawColumns;

  const mapped = mapColumns(rawRows, rawColumns, sourceId, opts.renameMap, report);
  const rows = mapped.rows, columns = mapped.columns;

  validateRequiredColumns(columns, required);
  standardizeMissing(rows, columns, report);
  standardizeDtypes(rows, columns, report);

  // Optional default for a blank exam date (used only by the manual Add form).
  if(opts.defaultExamDate && columns.has('exam_date')){
    rows.forEach(r => { if(r.exam_date === null) r.exam_date = opts.defaultExamDate; });
  }

  calculateAgeFromBirthDate(rows, columns, report);
  normalizeCategoricals(rows, columns, report);
  splitLocationName(rows, columns, report);
  fillMissingGender(rows, columns, report, opts.genderFillValue || DEFAULT_GENDER_FILL_VALUE);
  standardizeUnits(rows, columns, report.source_id_resolved || sourceId, report);
  flagOutOfRangeValues(rows, columns, report);
  flagKnownSentinelPhones(rows, columns, report);
  fixHeightWeightSwap(rows, columns, report);
  calculateBmiFromHeightWeight(rows, columns, report);

  const ds = sourceId || report.source_id_resolved || 'unknown';
  rows.forEach(r => { r.data_source = ds; });
  columns.add('data_source');
  report.rows_out = rows.length;
  return { rows, columns, report };
}

/* ---------------------------------------------------------------------------
   13-16. DATASET-LEVEL CLEANUP
--------------------------------------------------------------------------- */
function dropMissingNameRows(rows, report){
  const kept = rows.filter(r => r.full_name !== null && r.full_name !== undefined);
  report.rows_removed_missing_full_name = rows.length - kept.length;
  return kept;
}

/* Business key used for duplicates: full_name + phone(number) + exam_date,
   all present, phone not a known placeholder. Returns null if not eligible. */
function businessKey(name, phoneNum, examIso){
  if(name === null || name === undefined || name === '') return null;
  if(phoneNum === null || phoneNum === undefined || isNaN(phoneNum)) return null;
  if(!examIso) return null;
  if(KNOWN_SENTINEL_PHONES.has(phoneNum)) return null;
  return name + '|' + phoneNum + '|' + examIso;
}

function dropDuplicateRows(rows, columns, report){
  if(!(columns.has('full_name') && columns.has('phone') && columns.has('exam_date'))){
    report.duplicates_removed_by_name_phone_date = 0;
    return rows;
  }
  const seen = new Set(), out = [];
  let removed = 0;
  rows.forEach(r => {
    const k = businessKey(r.full_name, r.phone, r.exam_date);
    if(k === null){ out.push(r); return; }
    if(seen.has(k)){ removed++; return; }
    seen.add(k); out.push(r);
  });
  report.duplicates_removed_by_name_phone_date = removed;
  return out;
}

function dropOutlierRows(rows, columns, report){
  const perCol = {};
  OUTLIER_COLUMNS.forEach(c => {
    if(columns.has(c)) perCol[c] = { lower_bound: PLAUSIBLE[c][0], upper_bound: PLAUSIBLE[c][1], outlier_count: 0 };
  });
  const cols = Object.keys(perCol);
  const kept = [];
  rows.forEach(r => {
    let bad = false;
    for(let i = 0; i < cols.length; i++){
      const c = cols[i], v = r[c];
      if(v !== null && v !== undefined && (v < PLAUSIBLE[c][0] || v > PLAUSIBLE[c][1])){ perCol[c].outlier_count++; bad = true; }
    }
    if(!bad) kept.push(r);
  });
  report.outlier_removal = {
    bounds_and_counts_per_column: perCol,
    rows_removed_total: rows.length - kept.length,
    rows_remaining: kept.length
  };
  return kept;
}

function ageGroupOf(age){                        // pd.cut(right=True): (0,12], (12,18] ...
  if(age === null || age === undefined || isNaN(age)) return null;
  for(let i = 0; i < AGE_GROUP_LABELS.length; i++){
    if(age > AGE_GROUP_BINS[i] && age <= AGE_GROUP_BINS[i + 1]) return AGE_GROUP_LABELS[i];
  }
  return null;
}
function bmiCategoryOf(v){
  if(v === null || v === undefined || isNaN(v)) return null;
  for(let i = 0; i < BMI_CATEGORY_BINS.length; i++){ if(v < BMI_CATEGORY_BINS[i][0]) return BMI_CATEGORY_BINS[i][1]; }
  return 'Obese';
}

function finalizeDataset(rows, columns, opts, report){
  opts = opts || {};
  if(opts.dropMissingNames !== false) rows = dropMissingNameRows(rows, report);
  if(opts.deduplicate !== false) rows = dropDuplicateRows(rows, columns, report);
  if(opts.removeOutliers !== false) rows = dropOutlierRows(rows, columns, report);
  rows.forEach(r => { r.age_group = ageGroupOf(r.age); r.bmi_category = bmiCategoryOf(r.bmi); });
  // finalize_columns(): stable sort by exam_date ascending, missing last
  rows = rows.map((r, i) => [r, i]).sort((a, b) => {
    const x = a[0].exam_date, y = b[0].exam_date;
    if(x === y || (!x && !y)) return a[1] - b[1];
    if(!x) return 1;
    if(!y) return -1;
    return x < y ? -1 : (x > y ? 1 : a[1] - b[1]);
  }).map(p => p[0]);
  return rows;
}

/* preprocessing.preprocess_data(): the single entry point. */
function preprocessData(rawRows, opts){
  opts = opts || {};
  const report = {};
  const std = standardizeSource(rawRows, Object.assign({}, opts, { report }));
  const rows = finalizeDataset(std.rows, std.columns, opts, report);
  return { rows, columns: std.columns, report };
}

/* ---------------------------------------------------------------------------
   17. SITE ADAPTER  (standard schema  ->  `patients` table shape)
--------------------------------------------------------------------------- */
const asText = v => (v === null || v === undefined) ? '' : String(v).trim();
function roundTo(v, d){
  if(v === null || v === undefined || isNaN(v)) return null;
  if(d === null || d === undefined) return v;
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
}

function toSiteRecord(r){
  return {
    id: Date.now() + Math.floor(Math.random() * 100000),
    exam_date: r.exam_date || null,
    full_name: r.full_name ? String(r.full_name).trim() : null,
    gender: r.gender === undefined ? null : r.gender,
    phone: r._phone_text !== undefined ? r._phone_text : asText(r.phone),
    email: asText(r.email),
    national_id: asText(r.national_id),
    birth_date: r.birth_date || '',
    age: r.age === undefined ? null : r.age,
    height_cm: r.height_cm === undefined ? null : r.height_cm,
    weight_kg: r.weight_kg === undefined ? null : r.weight_kg,
    bmi: roundTo(r.bmi, BMI_STORE_DECIMALS),
    blood_sugar: r.blood_sugar_mgdl === undefined ? null : r.blood_sugar_mgdl,
    bp_systolic: r.blood_pressure_systolic === undefined ? null : r.blood_pressure_systolic,
    bp_diastolic: r.blood_pressure_diastolic === undefined ? null : r.blood_pressure_diastolic,
    cholesterol: r.cholesterol_mgdl === undefined ? null : r.cholesterol_mgdl,
    practitioner: asText(r.practitioner_name),
    location: asText(r.location_name),
    city: asText(r.city),
    neighborhood: asText(r.neighborhood),
    marital_status: asText(r.marital_status),
    family_size: r.family_size === undefined ? null : r.family_size,
    workplace: asText(r.workplace),
    skin_disease: asText(r.skin_disease),
    skin_type: asText(r.skin_type),
    has_children: asText(r.has_children),
    obesity_actions_taken: asText(r.obesity_actions_taken),
    obesity_medications: asText(r.obesity_medications)
  };
}

/* Duplicate key for a record that is ALREADY in site shape (rows loaded from
   the database, or the subset of columns fetched for the duplicate check).
   Built the same way the pipeline builds it for new rows so the two match. */
function siteBusinessKey(p){
  const name = (p.full_name === null || p.full_name === undefined) ? null
             : normalizeArabicLetters(String(p.full_name).trim());
  const phoneNum = coerceNumeric(p.phone);
  let exam = null;
  if(p.exam_date){
    const ctx = { unparseable: [], hijri: [] };
    exam = parseMixedDateOne(p.exam_date, PLAUSIBLE_YEAR_RANGE, ctx);
  }
  return businessKey(name, phoneNum, exam);
}

/* Drops rows whose business key already exists in `existingKeys` (a Set built
   from siteBusinessKey). New keys are added as they are accepted. */
function dropRowsAlreadySaved(rows, existingKeys, report){
  const keys = new Set(existingKeys);
  const out = [];
  let removed = 0;
  rows.forEach(r => {
    const k = businessKey(r.full_name, r.phone, r.exam_date);
    if(k !== null){
      if(keys.has(k)){ removed++; return; }
      keys.add(k);
    }
    out.push(r);
  });
  report.duplicates_already_saved = removed;
  return out;
}

return {
  // pipeline
  preprocessData, standardizeSource, finalizeDataset,
  dropRowsAlreadySaved, siteBusinessKey, toSiteRecord,
  // helpers reused by the dashboard
  normalizeArabicLetters, normalizeColName, coerceNumeric, splitLocationString,
  parseMixedDateOne, convertHijriToGregorian, ageGroupOf, bmiCategoryOf,
  // config the UI/tests may read
  DEFAULT_GENDER_FILL_VALUE, PLAUSIBLE, COLUMN_ALIASES, SOURCE_REGISTRY, CITY_REGISTRY,
  BMI_STORE_DECIMALS, DEFAULT_REQUIRED_FIELDS
};
})();


/* ---------------- SITE WIRING FOR THE PREPROCESSING PIPELINE ----------------
   Every path that brings data into the dashboard goes through Preprocess:
     * spreadsheet upload      -> handleUploadDataFile()  (full pipeline)
     * Add / Edit record form  -> saveRecord()            (full pipeline)
     * records read back from the database -> normalizeExistingPatients()
       (standardization only; saved rows are never dropped on load) */
const normalizeArabicLetters = Preprocess.normalizeArabicLetters;

/* Set to false to show saved rows exactly as stored instead of re-running
   the standardization step (BMI recalculation, gender fill, etc.) on load. */
const PREPROCESS_SAVED_ROWS_ON_LOAD = true;

function isSentinelPhone(phone){
  const n = Preprocess.coerceNumeric(phone);
  return n === 500000000 || n === 555555555;
}

/* Duplicate keys for records already in site shape (saved rows). */
function buildSavedKeySet(list){
  const keys = new Set();
  (list || []).forEach(p => { const k = Preprocess.siteBusinessKey(p); if(k !== null) keys.add(k); });
  return keys;
}

function normalizeExistingPatients(rows){
  rows = rows || [];
  if(!rows.length || !PREPROCESS_SAVED_ROWS_ON_LOAD) return rows;
  try{
    // The database `id` is the row's primary key, NOT the patient's national
    // ID -- keep it out of the pipeline (the alias table maps a column named
    // "id" to national_id) and re-attach it afterwards.
    const ids = rows.map(p => (p && p.id != null) ? p.id : null);
    const stripped = rows.map(p => { const o = Object.assign({}, p); delete o.id; return o; });
    const std = Preprocess.standardizeSource(stripped, { requiredFields: [] });
    return std.rows.map((r, i) => {
      const rec = Preprocess.toSiteRecord(r);
      if(ids[i] != null) rec.id = ids[i];
      return rec;
    });
  }catch(e){
    console.error('Standardizing saved rows failed; showing them as stored', e);
    return rows;
  }
}

/* ---------------- DEDUPE ALL SAVED DATA (admin cleanup) ----------------
   Unlike the upload/add path (which only screens a NEW upload/add
   against what's already saved), this scans the ENTIRE already-saved
   dataset itself for internal duplicates and deletes them directly -- for
   cleaning up records that predate this duplicate logic, or that slipped
   in before it existed. Same two-stage order as preprocessing.py's
   finalize_dataset(): exact whole-record duplicates first (stricter,
   safer), then business-key (full_name + phone + exam_date) duplicates,
   with the same sentinel-phone exclusion as the upload path. */
function dropBusinessKeyDuplicatesInSet(rows, report){
  const seenKeys = new Set();
  const out = [];
  let removed = 0;
  for(const rec of rows){
    if(rec.full_name && rec.phone && rec.exam_date && !isSentinelPhone(rec.phone)){
      const key = `${rec.full_name}|${rec.phone}|${rec.exam_date}`;
      if(seenKeys.has(key)){ removed++; continue; }
      seenKeys.add(key);
    }
    out.push(rec);
  }
  if(report) report.business_key_duplicates_removed = removed;
  return out;
}

async function dedupeAllData(){
  alert('Remove Duplicates is turned off: your data contains intentional copies that must be kept.');
}

/* ---------------- GEOGRAPHY: City / Neighborhood / Venue ----------------
   Location strings are split with the SAME logic as the preprocessing
   pipeline (Preprocess.splitLocationString = split_location_name()): the city
   is recognised by name wherever it sits in the string, "حي ..." / "... District"
   segments become the neighborhood, and what is left is the venue.
   Only when neither the record nor the location text yields a city/
   neighborhood does the dashboard fall back to its long-standing display
   defaults (legacy bare branch names group under "Riyadh" / "Not Specified"),
   so the existing filters keep working. Those defaults are display-only and
   are never written to the database. */
const geoCache = new Map();
function deriveGeo(rawLocation){
  const loc = String(rawLocation || '').trim();
  if(geoCache.has(loc)) return geoCache.get(loc);
  let result;
  if(!loc){
    result = { city: 'Unknown', neighborhood: 'Not Specified', venue: 'Not Specified' };
  } else {
    const g = Preprocess.splitLocationString(loc);
    result = { city: g.city || 'Riyadh', neighborhood: g.neighborhood || 'Not Specified', venue: g.venue || loc };
  }
  geoCache.set(loc, result);
  return result;
}
/* City / neighborhood recorded on the patient (supplied by the source or
   derived at ingestion) win over the location-string derivation. */
function geoOf(p){
  const g = deriveGeo(p.location);
  return { city: p.city || g.city, neighborhood: p.neighborhood || g.neighborhood, venue: g.venue };
}

/* ---------------- DATE SLICER ----------------
   A range over the exam dates in the data. It filters everything on the page
   (KPIs, charts, table, export, "delete filtered") like any other filter.
   dateFrom / dateTo are ISO dates; '' means that end is open, so with the
   slicer at full range no record is excluded -- including records that have
   no exam date. Once a range is chosen, undated records are excluded. */
let dateFrom = '', dateTo = '';
let dsMinIso = null, dsMaxIso = null;
const DS_DAY = 86400000;
let dsTimer;

const dsMs = iso => Date.parse(iso + 'T00:00:00Z');
const dsIdx = iso => Math.round((dsMs(iso) - dsMs(dsMinIso)) / DS_DAY);
const dsIso = idx => new Date(dsMs(dsMinIso) + idx * DS_DAY).toISOString().slice(0, 10);
const dsEl = id => document.getElementById(id);

/* duplicate refreshDateSlicerBounds() removed - the server-mode version near the end of the file is the one that runs */

function syncDateSlicerUi(){
  if(dsMinIso === null) return;
  const from = dateFrom && dateFrom > dsMinIso ? dateFrom : dsMinIso;
  const to = dateTo && dateTo < dsMaxIso ? dateTo : dsMaxIso;
  const span = Math.max(dsIdx(dsMaxIso), 1);
  const a = dsIdx(from), b = dsIdx(to);
  dsEl('dsMin').value = a; dsEl('dsMax').value = b;
  dsEl('dsFrom').value = from; dsEl('dsTo').value = to;
  const range = dsEl('dsRange');
  range.style.left = (a / span * 100) + '%';
  range.style.width = ((b - a) / span * 100) + '%';
  // when both thumbs are at the far right the min thumb must stay grabbable
  dsEl('dsMin').style.zIndex = a > span / 2 ? 5 : 3;
  dsEl('dsMax').style.zIndex = 4;
  document.querySelectorAll('#dsPresets button').forEach(btn => {
    const pr = btn.dataset.preset;
    const active = pr === 'all' ? (!dateFrom && !dateTo)
                 : (!dateTo && dateFrom && dateFrom === dsPresetFrom(+pr));
    btn.classList.toggle('active', !!active);
  });
}

function dsPresetFrom(days){                           // counted back from the latest record date
  const iso = dsIso(Math.max(dsIdx(dsMaxIso) - (days - 1), 0));
  return iso <= dsMinIso ? dsMinIso : iso;
}

function scheduleSlicerRender(){
  clearTimeout(dsTimer);
  dsTimer = setTimeout(renderFiltered, 80);
}

function onDateSlider(which){
  if(dsMinIso === null) return;
  let a = +dsEl('dsMin').value, b = +dsEl('dsMax').value;
  if(which === 'min' && a > b) a = b;                  // thumbs cannot cross
  if(which === 'max' && b < a) b = a;
  const span = dsIdx(dsMaxIso);
  dateFrom = a <= 0 ? '' : dsIso(a);                   // touching an end = open-ended
  dateTo = b >= span ? '' : dsIso(b);
  syncDateSlicerUi();
  scheduleSlicerRender();
}

function onDateInputChange(){
  if(dsMinIso === null) return;
  let from = dsEl('dsFrom').value || dsMinIso, to = dsEl('dsTo').value || dsMaxIso;
  from = from < dsMinIso ? dsMinIso : (from > dsMaxIso ? dsMaxIso : from);
  to = to < dsMinIso ? dsMinIso : (to > dsMaxIso ? dsMaxIso : to);
  if(from > to){ if(document.activeElement === dsEl('dsTo')) from = to; else to = from; }
  dateFrom = from <= dsMinIso ? '' : from;
  dateTo = to >= dsMaxIso ? '' : to;
  syncDateSlicerUi();
  renderFiltered();
}

function setDatePreset(p){
  if(dsMinIso === null) return;
  if(p === 'all'){ dateFrom = ''; dateTo = ''; }
  else { const f = dsPresetFrom(p); dateFrom = f <= dsMinIso ? '' : f; dateTo = ''; }
  syncDateSlicerUi();
  renderFiltered();
}

/* duplicate updateDateSlicerCount() removed - the server-mode version near the end of the file is the one that runs */

/* ---------------- FILTERS ---------------- */
let filterOptionsBuilt = false;

/* duplicate populateFilterOptions() removed - the server-mode version near the end of the file is the one that runs */

// Called when the City filter changes -- Neighborhood and Testing site both
// depend on which city is selected, so their option lists must be rebuilt
// (clearing any previous selection that no longer belongs to the new city)
// before re-filtering the table.
function onCityFilterChange(){
  populateFilterOptions();
  onFilterChange();
}

// Called when the Neighborhood filter changes -- Testing site depends on
// which neighborhood is selected, so its list must be rebuilt the same way.
function onNeighborhoodFilterChange(){
  populateFilterOptions();
  onFilterChange();
}

/* duplicate getFilteredPatients() removed - the server-mode version near the end of the file is the one that runs */

function onFilterChange(){
  renderFiltered();
}

let searchTimer;
function onSearchInput(){
  clearTimeout(searchTimer);
  searchTimer = setTimeout(onFilterChange, 300);
}

function resetFilters(){
  document.getElementById('filterSearch').value = '';
  document.getElementById('filterGender').value = 'all';
  document.getElementById('filterCity').value = 'all';
  document.getElementById('filterNeighborhood').value = 'all';
  document.getElementById('filterLocation').value = 'all';
  document.getElementById('filterPractitioner').value = 'all';
  document.getElementById('filterBmi').value = 'all';
  document.getElementById('filterAgeGroup').value = 'all';
  document.getElementById('filterSkinType').value = 'all';
  document.getElementById('filterChildren').value = 'all';
  ['glu','sys','chol'].forEach(k => { const e = document.getElementById('filter_'+k); if(e) e.value = 'all'; });
  dateFrom = ''; dateTo = '';
  populateFilterOptions();
  renderFiltered();
}

/* ---------------- RENDER: KPIs ---------------- */
/* duplicate avg() removed - the server-mode version near the end of the file is the one that runs */

function ageBracket(age){
  if(age==null || isNaN(age)) return 'Unknown';
  if(age<=12) return '0-12';
  if(age<=18) return '13-18';
  if(age<=30) return '19-30';
  if(age<=45) return '31-45';
  if(age<=60) return '46-60';
  return '60+';
}

// Groups a list by a normalized (trimmed, lowercased) key, but displays the most
// common original-case label for that group — avoids "Name" and "name" splitting counts.
function normalizedGroupCounts(list, getRaw){
  const buckets = {};
  list.forEach(item => {
    const raw = getRaw(item);
    if(!raw) return;
    const key = String(raw).trim().toLowerCase();
    if(!key) return;
    if(!buckets[key]) buckets[key] = {count:0, labelCounts:{}};
    buckets[key].count++;
    const label = String(raw).trim();
    buckets[key].labelCounts[label] = (buckets[key].labelCounts[label]||0)+1;
  });
  return Object.values(buckets).map(b => {
    const bestLabel = Object.keys(b.labelCounts).sort((a,c)=>b.labelCounts[c]-b.labelCounts[a])[0];
    return { label: bestLabel, count: b.count };
  }).sort((a,b)=>b.count-a.count);
}

function monthKey(dateStr){
  return dateStr ? dateStr.slice(0,7) : null;
}
function monthLabel(ym){
  const [y,m] = ym.split('-');
  const names = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return names[Number(m)-1] + ' ' + y;
}

/* ---------------- RENDER: KPIs ---------------- */
function avg(arr){ const v = arr.filter(x=>x!=null && !isNaN(x)); return v.length ? v.reduce((a,b)=>a+b,0)/v.length : 0; }

/* A blank gender is stored as "Unknown" by the preprocessing pipeline; that is
   "not recorded", so it must not count as a reported gender. */
function isGenderReported(p){ return !!p.gender && p.gender !== Preprocess.DEFAULT_GENDER_FILL_VALUE; }

function renderKpis(data){
  const total = data.length;
  const avgBmi = avg(data.map(p=>computeBmi(p)));
  const avgAge = avg(data.map(p=>p.age));
  const vitalsSubset = data.filter(p=>p.blood_sugar!=null || p.bp_systolic!=null || isGenderReported(p));
  const coveragePct = total ? Math.round((vitalsSubset.length/total)*100) : 0;
  const dates = data.map(p=>p.exam_date).filter(Boolean).sort();
  const periodLabel = dates.length ? `${dates[0]} → ${dates[dates.length-1]}` : '—';

  document.getElementById('heroTotal').textContent = patients.length;
  document.getElementById('heroLocations').textContent = new Set(patients.map(p=>p.location).filter(Boolean)).size;

  const cards = [
    {label:t('kpi-total'), value: total, sub: periodLabel, subClass:'flat', icon:'👥'},
    {label:t('kpi-avgage'), value: total?avgAge.toFixed(0)+' yrs':'—', sub: total?`n = ${total}`:'No data', subClass:'flat', icon:'🎂'},
    {label:t('kpi-avgbmi'), value: total?avgBmi.toFixed(1):'—', sub: total?bmiCategory(avgBmi)+` · n = ${total}`:'No data', subClass: avgBmi>=25?'down':'up', icon:'⚖️'},
    {label:t('kpi-coverage'), value: total?coveragePct+'%':'—', sub: `${vitalsSubset.length} of ${total} screenings include gender/sugar/BP`, subClass: coveragePct<50?'down':'up', icon:'🩺'},
    {label:t('kpi-locations'), value: new Set(data.map(p=>p.location).filter(Boolean)).size.toLocaleString(), sub:'Distinct, in current view', subClass:'flat', icon:'📍'},
    {label:t('kpi-practitioners'), value: new Set(data.map(p=>p.practitioner).filter(Boolean)).size.toLocaleString(), sub:'Distinct, in current view', subClass:'flat', icon:'🩺'}
  ];
  document.getElementById('kpiRow').innerHTML = cards.map(c => `
    <div class="kpi-card">
      <div class="kpi-icon" style="background:var(--teal-light);">${c.icon}</div>
      <div class="kpi-label">${c.label}</div>
      <div class="kpi-value">${c.value}</div>
      <div class="kpi-sub ${c.subClass}">${c.sub}</div>
    </div>
  `).join('');

  const demoBadge = document.getElementById('demoBadge');
  if(demoBadge) demoBadge.textContent = `n = ${total}`;
}

/* ---------------- RENDER: CHARTS ---------------- */
function destroyChart(key){ if(charts[key]) charts[key].destroy(); }

function renderDemographics(data){
  const palette = {
    Underweight:'#3B6FD1', Normal:'#22A06B', Overweight:'#F5A623', Obese:'#E5484D', Unknown:'#B7C7C3'
  };
  const bmiCounts = {};
  data.forEach(p=>{ const c = bmiCategory(computeBmi(p)); bmiCounts[c] = (bmiCounts[c]||0)+1; });
  const bmiOrder = ['Underweight','Normal','Overweight','Obese','Unknown'];
  const bmiLabels = bmiOrder.filter(l => bmiCounts[l]);
  destroyChart('bmi');
  charts.bmi = new Chart(document.getElementById('bmiDonut'), {
    type:'doughnut',
    data:{ labels:bmiLabels, datasets:[{ data:bmiLabels.map(l=>bmiCounts[l]), backgroundColor:bmiLabels.map(l=>palette[l]), borderWidth:0 }] },
    options:{ cutout:'68%', plugins:{ legend:{display:false} } }
  });
  document.getElementById('bmiLegend').innerHTML = bmiLabels.length ? bmiLabels.map(l=>`<div class="legend-item"><div class="legend-dot" style="background:${palette[l]}"></div>${l} (${bmiCounts[l]})</div>`).join('') : '<div class="legend-item">No records in view</div>';

  const ageOrder = ['0-12','13-18','19-30','31-45','46-60','60+'];
  const ageCounts = {};
  data.forEach(p=>{ const b = ageBracket(p.age); ageCounts[b] = (ageCounts[b]||0)+1; });
  const ageLabels = ageOrder.filter(a => ageCounts[a]);
  destroyChart('age');
  charts.age = new Chart(document.getElementById('ageBar'), {
    type:'bar',
    data:{ labels:ageLabels, datasets:[{ label:'Patients', data:ageLabels.map(a=>ageCounts[a]), backgroundColor:'#1F5A86', borderRadius:8, maxBarThickness:36 }] },
    options:{ plugins:{legend:{display:false}}, scales:{ y:{grid:{color:'#EAF2F8'}, beginAtZero:true}, x:{grid:{display:false}} } }
  });

  const genderCounts = {};
  data.forEach(p=>{ if(p.gender) genderCounts[p.gender] = (genderCounts[p.gender]||0)+1; });
  const genderPalette = {female:'#FF6B5C', male:'#1F5A86'};
  const genderLabels = ['female','male'].filter(g => genderCounts[g] !== undefined);
  const genderTotal = genderLabels.reduce((s,g)=>s+genderCounts[g], 0);
  destroyChart('gender');
  charts.gender = new Chart(document.getElementById('genderBar'), {
    type:'bar',
    data:{
      labels:['Patients'],
      datasets: genderLabels.length ? genderLabels.map(g => ({
        label:g, data:[genderCounts[g]], backgroundColor: genderPalette[g] || '#B7C7C3',
        borderRadius:8, barThickness:32
      })) : [{label:'No data', data:[0], backgroundColor:'#E5EDEB'}]
    },
    options:{
      indexAxis:'y', responsive:true, maintainAspectRatio:false,
      scales:{ x:{stacked:true, display:false}, y:{stacked:true, display:false} },
      plugins:{ legend:{display:false} }
    }
  });
  const genderSub = document.getElementById('genderSubLabel');
  if(genderSub) genderSub.textContent = `Male vs female — reported for ${genderTotal} of ${data.length} patients`;
  document.getElementById('genderLegend').innerHTML = genderLabels.length ? genderLabels.map(g=>{
    const pct = genderTotal ? Math.round((genderCounts[g]/genderTotal)*100) : 0;
    return `<div class="legend-item"><div class="legend-dot" style="background:${genderPalette[g]||'#B7C7C3'}"></div>${g} — ${genderCounts[g]} (${pct}%)</div>`;
  }).join('') : '<div class="legend-item">No gender data reported in view</div>';
}

function renderVitalsSection(data){
  const total = data.length;
  const vitalsSubset = data.filter(p=>p.blood_sugar!=null || p.bp_systolic!=null);
  const banner = document.getElementById('vitalsBanner');
  const badge = document.getElementById('vitalsBadge');
  if(badge) badge.textContent = `n = ${vitalsSubset.length} of ${total}`;
  if(banner){
    if(total > 0 && vitalsSubset.length < total){
      banner.classList.add('show');
      banner.innerHTML = `<span class="icon">⚠️</span> Blood sugar and blood pressure were only recorded for ${vitalsSubset.length} of ${total} screenings in view (${total?Math.round(vitalsSubset.length/total*100):0}%). The charts below reflect that subset only — treat it as directional, not fully representative.`;
    }else{
      banner.classList.remove('show');
    }
  }

  // Screening volume — uses the FULL dataset (exam_date is always present)
  const volCounts = {};
  data.forEach(p=>{ if(p.exam_date){ const mk = monthKey(p.exam_date); volCounts[mk] = (volCounts[mk]||0)+1; } });
  const volMonths = Object.keys(volCounts).sort();
  destroyChart('volume');
  charts.volume = new Chart(document.getElementById('volumeBar'), {
    type:'bar',
    data:{ labels:volMonths.map(monthLabel), datasets:[{ label:'Exams', data:volMonths.map(m=>volCounts[m]), backgroundColor:'#1F5A86', borderRadius:6, maxBarThickness:28 }] },
    options:{ plugins:{legend:{display:false}}, scales:{ y:{grid:{color:'#EAF2F8'}, beginAtZero:true}, x:{grid:{display:false}, ticks:{maxRotation:60, minRotation:60}} } }
  });

  // Vitals over time -- uses ONLY the subset with recorded vitals
  renderVitalsTimeCharts(vitalsSubset);
}

/* ---------------- VITALS OVER TIME (daily/monthly averages) ----------------
   Three charts built from AVERAGES per bucket, not one point per raw record:
     1. average blood sugar per bucket                    (line + points)
     2. average systolic blood pressure per bucket         (line + points)
     3. combo: average BP as one bar per bucket (left axis) + average sugar
        as a line with a point per bucket (right axis), plus the correlation
        between the two computed from the individual readings (not the
        bucket averages) across records that have BOTH.
   The bucket is a day when the data spans <= 62 days, otherwise a month --
   the same threshold timeTicks() below already uses -- so a short view (a
   single month of screenings) still shows daily detail, while a multi-year
   view collapses to a readable monthly trend instead of thousands of
   overlapping points. */
const VITALS_COLORS = {
  sugar:'#FF6B5C', sugarLine:'rgba(255,107,92,0.9)',
  bp:'#1F5A86',    bpLine:'rgba(31,90,134,0.9)',
  bpBar:'rgba(31,90,134,0.65)'
};
const DAY_MS = 86400000;

function round1(v){ return v == null ? null : Math.round(v * 10) / 10; }

/* Buckets every record that has exam_date and at least one of blood_sugar /
   bp_systolic into a day or month key, averaging each metric independently
   within the bucket (a bucket can have sugar readings without BP readings,
   or vice versa). Granularity is chosen from the actual span of dates
   present. Returns { buckets, granularity } with buckets sorted by date,
   each { k, x (ms), avgSugar, nSugar, avgBp, nBp }. */
function buildVitalsBuckets(subset){
  const dated = subset.filter(p => p.exam_date && (p.blood_sugar != null || p.bp_systolic != null));
  if(!dated.length) return { buckets: [], granularity: 'day' };
  const days = dated.map(p => String(p.exam_date).slice(0, 10)).sort();
  const spanDays = (Date.parse(days[days.length - 1] + 'T00:00:00Z') - Date.parse(days[0] + 'T00:00:00Z')) / DAY_MS;
  const granularity = spanDays <= 62 ? 'day' : 'month';
  const keyOf = d => granularity === 'month' ? d.slice(0, 7) : d;
  const xOf = k => granularity === 'month' ? Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, 1) : Date.parse(k + 'T00:00:00Z');
  const map = {};
  dated.forEach(p => {
    const k = keyOf(String(p.exam_date).slice(0, 10));
    if(!map[k]) map[k] = { sumS: 0, nS: 0, sumB: 0, nB: 0 };
    if(p.blood_sugar != null){ map[k].sumS += p.blood_sugar; map[k].nS++; }
    if(p.bp_systolic != null){ map[k].sumB += p.bp_systolic; map[k].nB++; }
  });
  const buckets = Object.keys(map).sort().map(k => {
    const b = map[k];
    return {
      k, x: xOf(k),
      avgSugar: b.nS ? round1(b.sumS / b.nS) : null, nSugar: b.nS,
      avgBp: b.nB ? round1(b.sumB / b.nB) : null, nBp: b.nB
    };
  });
  return { buckets, granularity };
}

/* Tick positions on the time axis: month starts for long spans, evenly spaced
   days for short ones (so a single-month view is still readable). */
function timeTicks(minX, maxX, maxTicks){
  const spanDays = (maxX - minX) / DAY_MS;
  const out = [];
  if(spanDays <= 62){
    const step = Math.max(1, Math.ceil(spanDays / maxTicks));
    for(let v = Math.ceil(minX / DAY_MS) * DAY_MS; v <= maxX; v += step * DAY_MS) out.push(v);
    return { values: out, monthly: false };
  }
  const a = new Date(minX);
  let y = a.getUTCFullYear(), m = a.getUTCMonth();
  const all = [];
  while(Date.UTC(y, m, 1) <= maxX){
    const v = Date.UTC(y, m, 1);
    if(v >= minX) all.push(v);
    m++; if(m > 11){ m = 0; y++; }
  }
  const step = Math.max(1, Math.ceil(all.length / maxTicks));
  for(let i = 0; i < all.length; i += step) out.push(all[i]);
  return { values: out, monthly: true };
}

function renderVitalsTimeCharts(subset){
  const { buckets, granularity } = buildVitalsBuckets(subset);
  const sugarPts = buckets.filter(b => b.avgSugar != null);
  const bpPts    = buckets.filter(b => b.avgBp != null);
  const totalSugarRecs = sugarPts.reduce((s, b) => s + b.nSugar, 0);
  const totalBpRecs    = bpPts.reduce((s, b) => s + b.nBp, 0);
  const bothRaw = subset.filter(p => p.exam_date && p.blood_sugar != null && p.bp_systolic != null);

  const setSub = (id, txt) => { const el = document.getElementById(id); if(el) el.textContent = txt; };
  const avgKey = granularity === 'month' ? 'sub-avg-monthly' : 'sub-avg-daily';
  setSub('sugarLineSub', sugarPts.length ? tf(avgKey, { n: sugarPts.length.toLocaleString(), recs: totalSugarRecs.toLocaleString() }) : t('vitals-none'));
  setSub('bpLineSub',    bpPts.length    ? tf(avgKey, { n: bpPts.length.toLocaleString(), recs: totalBpRecs.toLocaleString() })    : t('vitals-none'));
  const corr = pearsonPairs(bothRaw.map(p => [p.bp_systolic, p.blood_sugar]));
  setSub('comboSub', buckets.length
    ? tf(avgKey, { n: buckets.length.toLocaleString(), recs: bothRaw.length.toLocaleString() }) + (corr ? tf('combo-r', { r: corr.r.toFixed(2), k: corr.n.toLocaleString() }) : '')
    : t('vitals-none'));

  // shared time axis (padded so the first/last points aren't on the frame)
  const xs = buckets.map(b => b.x);
  const hasData = xs.length > 0;
  const pad = granularity === 'month' ? DAY_MS * 15 : DAY_MS / 2;
  const minX = hasData ? xs[0] - pad : undefined, maxX = hasData ? xs[xs.length - 1] + pad : undefined;
  const tk = hasData ? timeTicks(minX, maxX, 10) : { values: [], monthly: granularity === 'month' };
  const fmtTick = v => {
    const iso = new Date(v).toISOString();
    return tk.monthly ? monthLabel(iso.slice(0, 7)) : iso.slice(0, 10);
  };
  const xScale = {
    type: 'linear', min: minX, max: maxX, grid: { display: false },
    afterBuildTicks: sc => { sc.ticks = tk.values.map(v => ({ value: v })); },
    ticks: { callback: fmtTick, maxRotation: 50, minRotation: 0 }
  };
  const yAxis = (title, color, extra) => Object.assign({
    grid: { color: '#EAF2F8' }, title: { display: true, text: title, color, font: { weight: 700 } }, ticks: { color }
  }, extra || {});
  const baseOptions = (scales, tooltipExtra) => ({
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { mode: 'nearest', axis: 'x', intersect: false },
    plugins: {
      legend: { position: 'bottom', labels: { font: { weight: 700 } } },
      tooltip: { callbacks: Object.assign({ title: items => items.length ? items[0].raw.k : '' }, tooltipExtra || {}) }
    },
    scales: Object.assign({ x: xScale }, scales)
  });
  const sugarPoint = b => ({ x: b.x, y: b.avgSugar, k: b.k, n: b.nSugar });
  const bpPoint    = b => ({ x: b.x, y: b.avgBp, k: b.k, n: b.nBp });
  const lineDs = (label, data, color, yAxisID) => ({
    type: 'line', label, data, yAxisID, parsing: false, normalized: true,
    showLine: true, borderColor: color, backgroundColor: color,
    pointBackgroundColor: color, pointBorderColor: color,
    borderWidth: 2, tension: 0.15, spanGaps: true, pointRadius: 3, pointHoverRadius: 5
  });
  const nTooltip = ctx => tf('pt-n-records', { n: ctx.raw.n });

  // 1. average blood sugar per bucket
  destroyChart('sugarLine');
  charts.sugarLine = new Chart(document.getElementById('sugarLine'), {
    type: 'line',
    data: { datasets: [ lineDs(t('lbl-sugar'), sugarPts.map(sugarPoint), VITALS_COLORS.sugar) ] },
    options: baseOptions({ y: yAxis('mg/dL', VITALS_COLORS.sugar) }, { afterLabel: nTooltip })
  });

  // 2. average systolic blood pressure per bucket
  destroyChart('bpLine');
  charts.bpLine = new Chart(document.getElementById('bpLine'), {
    type: 'line',
    data: { datasets: [ lineDs(t('lbl-bp'), bpPts.map(bpPoint), VITALS_COLORS.bp) ] },
    options: baseOptions({ y: yAxis('mmHg', VITALS_COLORS.bp) }, { afterLabel: nTooltip })
  });

  // 3. combo: BP bars (left) + sugar line (right), one entry per bucket
  destroyChart('vitalsCombo');
  const barPx = Math.max(3, Math.min(28, 520 / Math.max(bpPts.length, 1) * 0.7));
  charts.vitalsCombo = new Chart(document.getElementById('vitalsCombo'), {
    data: {
      datasets: [
        { type: 'bar', label: t('lbl-bp'), yAxisID: 'y', parsing: false, normalized: true,
          data: bpPts.map(bpPoint), backgroundColor: VITALS_COLORS.bpBar, barThickness: barPx, order: 2 },
        Object.assign(lineDs(t('lbl-sugar'), sugarPts.map(sugarPoint), VITALS_COLORS.sugar, 'y1'), { order: 1 })
      ]
    },
    options: baseOptions({
      y:  yAxis('mmHg', VITALS_COLORS.bp, { position: 'left', beginAtZero: true }),
      y1: yAxis('mg/dL', VITALS_COLORS.sugar, { position: 'right', grid: { drawOnChartArea: false } })
    }, { afterLabel: nTooltip })
  });
}


/* ---------------- CHOLESTEROL BY BMI CATEGORY ----------------
   Uses records that have BOTH a cholesterol reading and a determinable BMI
   (BMI category comes from the same computeBmi()/bmiCategory() the rest of
   the dashboard uses, so the categories always agree with the BMI donut).
   200 / 240 mg/dL are the usual total-cholesterol cut-offs (borderline /
   high); they are applied to the stored `cholesterol` value as-is. */
const CHOL_CATEGORY_ORDER = ['Underweight','Normal','Overweight','Obese'];
const CHOL_BMI_COLORS = { Underweight:'#3B6FD1', Normal:'#22A06B', Overweight:'#F5A623', Obese:'#E5484D' };
const CHOL_SMALL_N = 10;

function medianOf(arr){
  if(!arr.length) return null;
  const s = arr.slice().sort((a,b)=>a-b), m = Math.floor(s.length/2);
  return s.length % 2 ? s[m] : (s[m-1] + s[m]) / 2;
}
function pearsonPairs(pairs){
  const n = pairs.length;
  if(n < CHOL_SMALL_N) return null;
  const mx = pairs.reduce((s,p)=>s+p[0],0)/n, my = pairs.reduce((s,p)=>s+p[1],0)/n;
  let sxy = 0, sxx = 0, syy = 0;
  pairs.forEach(p => { sxy += (p[0]-mx)*(p[1]-my); sxx += (p[0]-mx)**2; syy += (p[1]-my)**2; });
  return (sxx === 0 || syy === 0) ? null : { r: sxy/Math.sqrt(sxx*syy), n };
}

function buildCholesterolStats(data){
  const byCat = {}; CHOL_CATEGORY_ORDER.forEach(c => { byCat[c] = []; });
  const pairs = [];
  let noBmi = 0, total = 0;
  data.forEach(p => {
    const chol = (p.cholesterol === '' || p.cholesterol == null) ? null : Number(p.cholesterol);
    if(chol == null || isNaN(chol)) return;
    total++;
    const bmi = computeBmi(p);
    if(bmi == null || isNaN(bmi)){ noBmi++; return; }
    byCat[bmiCategory(bmi)].push(chol);
    pairs.push([bmi, chol]);
  });
  const stats = CHOL_CATEGORY_ORDER.map(cat => {
    const v = byCat[cat], n = v.length;
    return {
      cat, n,
      avg: n ? round1(v.reduce((a,b)=>a+b,0)/n) : null,
      median: n ? round1(medianOf(v)) : null,
      pct200: n ? round1(v.filter(x=>x>=200).length / n * 100) : null,
      pct240: n ? round1(v.filter(x=>x>=240).length / n * 100) : null
    };
  });
  return { stats, total, noBmi, used: total - noBmi, corr: pearsonPairs(pairs) };
}

function renderCholesterolSection(data){
  const st = buildCholesterolStats(data);
  const none = st.used === 0;
  const badge = document.getElementById('cholBadge');
  if(badge) badge.textContent = `n = ${st.used}`;

  // subtitle: what the chart shows + correlation + small-sample caution
  let sub = none ? t('chol-none') : tf('sub-chol-bmi', { n: st.used.toLocaleString() });
  if(!none && st.corr) sub += tf('chol-r', { r: st.corr.r.toFixed(2), m: st.corr.n.toLocaleString() });
  if(!none && st.stats.some(s => s.n > 0 && s.n < CHOL_SMALL_N)) sub += tf('chol-small', { k: CHOL_SMALL_N });
  const subEl = document.getElementById('cholSub'); if(subEl) subEl.textContent = sub;

  // chart: bars = average cholesterol (left), line = % >= 200 (right), dashed = 200 mg/dL
  const labels = st.stats.map(s => s.cat);
  const tooltipN = ctx => { const s = st.stats[ctx.dataIndex]; return s && s.n ? tf('n-readings', { n: s.n }) : ''; };
  destroyChart('cholBmi');
  charts.cholBmi = new Chart(document.getElementById('cholBmiChart'), {
    data: {
      labels,
      datasets: [
        { type:'bar', label:t('lbl-chol-avg'), data: st.stats.map(s=>s.avg), yAxisID:'y',
          backgroundColor: labels.map(l => CHOL_BMI_COLORS[l]), borderRadius:6, maxBarThickness:64, order:3 },
        { type:'line', label:t('lbl-chol-thr'), data: labels.map(()=>200), yAxisID:'y',
          borderColor:'rgba(120,140,160,0.9)', borderDash:[6,5], borderWidth:1.5, pointRadius:0, pointHoverRadius:0, fill:false, order:2 },
        { type:'line', label:t('lbl-chol-pct'), data: st.stats.map(s=>s.pct200), yAxisID:'y1',
          borderColor:'#7A3FD1', backgroundColor:'#7A3FD1', borderWidth:2.5, tension:0.25, spanGaps:true,
          pointRadius:4.5, pointHoverRadius:6, order:1, clip:false }
      ]
    },
    options: {
      responsive:true, maintainAspectRatio:false, layout:{ padding:{ top:10 } },
      interaction:{ mode:'index', intersect:false },
      plugins:{
        legend:{ position:'bottom', labels:{ font:{ weight:700 } } },
        tooltip:{ callbacks:{ afterLabel: ctx => ctx.datasetIndex === 1 ? '' : tooltipN(ctx) } }
      },
      scales:{
        x:{ grid:{ display:false } },
        y:{ beginAtZero:true, grid:{ color:'#EAF2F8' }, position:'left',
            title:{ display:true, text:'mg/dL', font:{ weight:700 } } },
        y1:{ min:0, max:100, position:'right', grid:{ drawOnChartArea:false },
             ticks:{ color:'#7A3FD1', callback:v => v + '%' },
             title:{ display:true, text:'%', color:'#7A3FD1', font:{ weight:700 } } }
      }
    }
  });

  // summary table
  const body = document.getElementById('cholTableBody');
  if(body){
    const fmt = (v, suffix) => v == null ? '—' : v + (suffix || '');
    body.innerHTML = st.stats.map(s => `<tr>
      <td><span class="pill ${categoryClass(s.cat)}">${s.cat}</span></td>
      <td>${s.n.toLocaleString()}</td><td>${fmt(s.avg)}</td><td>${fmt(s.median)}</td>
      <td>${fmt(s.pct200, '%')}</td><td>${fmt(s.pct240, '%')}</td></tr>`).join('');
  }
  const tsub = document.getElementById('cholTableSub');
  if(tsub) tsub.textContent = none ? t('chol-none') : '';
  const ex = document.getElementById('cholExcluded');
  if(ex) ex.textContent = st.noBmi ? tf('chol-excluded', { n: st.noBmi.toLocaleString() }) : '';
}

function renderOperational(data){
  const TOP_N = 10;

  const locGroups = normalizedGroupCounts(data, p=>p.location);
  const locTop = locGroups.slice(0, TOP_N);
  const locOtherCount = locGroups.slice(TOP_N).reduce((s,g)=>s+g.count,0);
  const locChartData = locOtherCount>0 ? [...locTop, {label:`Other (${locGroups.length-TOP_N} locations)`, count:locOtherCount}] : locTop;
  destroyChart('loc');
  charts.loc = new Chart(document.getElementById('locationBar'), {
    type:'bar',
    data:{ labels:locChartData.map(g=>g.label), datasets:[{ label:'Records', data:locChartData.map(g=>g.count), backgroundColor: locChartData.map(g=>g.label.startsWith('Other')?'#B7C7C3':'#1F5A86'), borderRadius:8, maxBarThickness:22 }] },
    options:{
      indexAxis:'y', plugins:{legend:{display:false}},
      scales:{ x:{grid:{color:'#EAF2F8'}, beginAtZero:true}, y:{grid:{display:false}, ticks:{autoSkip:false, font:{size:10}}} }
    }
  });
  const locSub = document.getElementById('locationSubLabel');
  if(locSub) locSub.textContent = `Top ${Math.min(TOP_N,locGroups.length)} of ${locGroups.length} distinct locations`;

  const pracGroups = normalizedGroupCounts(data, p=>p.practitioner);
  const pracTop = pracGroups.slice(0, TOP_N);
  const pracOtherCount = pracGroups.slice(TOP_N).reduce((s,g)=>s+g.count,0);
  const pracChartData = pracOtherCount>0 ? [...pracTop, {label:`Other (${pracGroups.length-TOP_N} practitioners)`, count:pracOtherCount}] : pracTop;
  destroyChart('prac');
  charts.prac = new Chart(document.getElementById('practitionerBar'), {
    type:'bar',
    data:{ labels:pracChartData.map(g=>g.label), datasets:[{ label:'Exams conducted', data:pracChartData.map(g=>g.count), backgroundColor: pracChartData.map(g=>g.label.startsWith('Other')?'#B7C7C3':'#1F5A86'), borderRadius:8, maxBarThickness:22 }] },
    options:{
      indexAxis:'y', plugins:{legend:{display:false}},
      scales:{ x:{grid:{color:'#EAF2F8'}, beginAtZero:true}, y:{grid:{display:false}, ticks:{autoSkip:false, font:{size:10}}} }
    }
  });
  const pracSub = document.getElementById('practitionerSubLabel');
  const missingPrac = data.filter(p=>!p.practitioner).length;
  if(pracSub) pracSub.textContent = `Top ${Math.min(TOP_N,pracGroups.length)} of ${pracGroups.length} distinct practitioners` + (missingPrac ? ` · ${missingPrac} unassigned` : '');
}

/* ---------------- RENDER: TABLE ---------------- */
/* Rows currently shown in the records table (server mode keeps no full
   patient list in the browser, so Edit looks the row up here). */
let tableRows = [];
function editRecord(id){
  const rec = tableRows.find(r => Number(r.id) === Number(id));
  if(!rec){ alert('That row is no longer in the table. Refresh the list and try again.'); return; }
  openModal(rec);
}

function renderTable(data){
  // Viewer accounts only get the aggregate dashboard — never the raw,
  // identifiable per-patient rows (name, phone, individual vitals).
  // Skip building that markup entirely rather than just hiding it with
  // CSS, since hidden-but-rendered HTML is still readable via dev tools
  // or "View Source".
  if(currentRole === 'viewer'){
    document.getElementById('recordCount').textContent = '';
    document.getElementById('tableBody').innerHTML = '';
    return;
  }

  tableRows = Array.isArray(data) ? data : [];
  const TABLE_ROW_LIMIT = 200;
  document.getElementById('recordCount').textContent =
    data.length > TABLE_ROW_LIMIT
      ? `Showing first ${TABLE_ROW_LIMIT} of ${data.length} records \u2014 refine filters or export to Excel to see all`
      : `${data.length} record${data.length!==1?'s':''}`;

  if(data.length === 0){
    document.getElementById('tableBody').innerHTML = `<tr><td colspan="27"><div class="empty-state">${t('empty-state')}</div></td></tr>`;
    return;
  }

  document.getElementById('tableBody').innerHTML = data.slice(0, TABLE_ROW_LIMIT).map(p=>{
    const bmi = computeBmi(p);
    const cat = bmiCategory(bmi);
    return `<tr>
      <td>${escHtml(p.exam_date||'—')}</td>
      <td>${escHtml(p.full_name||'—')}</td>
      <td>${escHtml(p.gender||'Blank')}</td>
      <td>${escHtml(p.age??'—')}</td>
      <td>${escHtml(p.phone||'—')}</td>
      <td>${escHtml(p.height_cm??'—')}</td>
      <td>${escHtml(p.weight_kg??'—')}</td>
      <td>${escHtml(bmi??'—')}</td>
      <td><span class="pill ${categoryClass(cat)}">${escHtml(cat)}</span></td>
      <td>${escHtml(p.blood_sugar??'—')}</td>
      <td>${escHtml(p.bp_systolic??'—')}</td>
      <td>${escHtml(p.practitioner||'—')}</td>
      <td>${escHtml(p.location||'—')}</td>
      <td>${escHtml(p.email||'—')}</td>
      <td>${escHtml(p.national_id||'—')}</td>
      <td>${escHtml(p.birth_date||'—')}</td>
      <td>${escHtml(p.city||'—')}</td>
      <td>${escHtml(p.neighborhood||'—')}</td>
      <td>${escHtml(p.marital_status||'—')}</td>
      <td>${escHtml(p.family_size??'—')}</td>
      <td>${escHtml(p.has_children||'—')}</td>
      <td>${escHtml(p.workplace||'—')}</td>
      <td>${escHtml(p.skin_disease||'—')}</td>
      <td>${escHtml(p.skin_type||'—')}</td>
      <td>${escHtml(p.obesity_actions_taken||'—')}</td>
      <td>${escHtml(p.obesity_medications||'—')}</td>
      <td>${escHtml(p.cholesterol??'—')}</td>
      <td class="row-actions">
        <button class="btn-icon" title="${t('action-edit')}" onclick="editRecord(${Number(p.id)})">✎</button>
        <button class="btn-icon danger" title="${t('action-delete')}" onclick="deleteRecord(${Number(p.id)})">🗑</button>
      </td>
    </tr>`;
  }).join('');
}

/* duplicate renderFiltered() removed - the server-mode version near the end of the file is the one that runs */

function renderAll(){
  populateFilterOptions();
  renderFiltered();
}

/* Auto re-login on page refresh/reopen if a saved session exists, so people
   aren't dropped back to the login screen every time the page reloads. */
(async function restoreSession(){
  let session = null;
  try{ session = JSON.parse(sessionStorage.getItem(SESSION_STORAGE_KEY) || 'null'); }catch(e){ session = null; }
  if(!session || !session.email || !session.access_token || !['admin','viewer'].includes(session.role)) return;

  currentSession = session;
  await ensureFreshSession(); // refreshes, or logs out, if the token is stale
  if(!currentSession) return; // ensureFreshSession decided to log out

  currentRole = currentSession.role;
  document.getElementById('loginScreen').style.display = 'none';
  document.getElementById('dashScreen').style.display = 'block';
  document.getElementById('avatarInit').textContent = currentSession.email[0].toUpperCase();
  document.getElementById('avatarInit').title = currentSession.email + ' (' + currentRole + ')';

  applyRolePermissions();
  await loadPatients();
  renderAll();

  // Keep the session fresh in the background for long-open tabs.
  setInterval(ensureFreshSession, 5 * 60 * 1000);
})();


/* =====================================================================
   SERVER-SIDE MODE (appended) -- the browser no longer downloads patient rows.
   Later declarations override the earlier same-named functions above.
   ===================================================================== */
let baseDash = null;   /* unfiltered totals (cached) shown next to the filtered numbers */
function baseFilters(){ return { from:'', to:'', q:'', gender:'all', city:'all', neighborhood:'all', location:'all', practitioner:'all', bmi:'all', age:'all' }; }
async function getBase(sig){ if(!baseDash){ baseDash = await rpc('dl_dashboard', { f: baseFilters() }, sig); } return baseDash; }
const nf = x => Number(x).toLocaleString();
/* light "all data" bars drawn behind the filtered bars */
function ghostSet(data, extra){ return Object.assign({ label:'All data (unfiltered)', data, backgroundColor:'rgba(31,90,134,.16)', borderRadius:6, grouped:false, order:2 }, extra || {}); }
function ghostLegend(b){ return { display:!!b, position:'bottom', labels:{ boxWidth:10, font:{ size:11 } } }; }
let serverBounds = { min:null, max:null, total:0 }, renderToken = 0, optsSeq = 0, renderAbort = null;

async function rpc(name, body, signal){
  await ensureFreshSession();
  const r = await fetch(`${API}/api/rpc/${name}`, { method:'POST', headers: supabaseHeaders(), body: JSON.stringify(body || {}), signal });
  if(!r.ok) throw new Error(`${name}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
function setNote(msg, isErr){
  let el = document.getElementById('serverNote');
  if(!el){ document.getElementById('kpiRow').insertAdjacentHTML('afterend', '<div id="serverNote" style="font-size:12px;margin:6px 4px"></div>'); el = document.getElementById('serverNote'); }
  el.style.color = isErr ? '#E5484D' : '#5B7A8C'; el.textContent = msg || '';
}
function currentFilters(){
  const v = id => (document.getElementById(id) || {}).value || 'all';
  return { from: dateFrom || '', to: dateTo || '', q: ((document.getElementById('filterSearch') || {}).value || '').trim(),
    gender: v('filterGender'), city: v('filterCity'), neighborhood: v('filterNeighborhood'), location: v('filterLocation'),
    practitioner: v('filterPractitioner'), bmi: v('filterBmi'), age: v('filterAgeGroup'),
    skin_type: v('filterSkinType'), has_children: v('filterChildren'), ...vitalBandFilters() };
}
/* Exam-range filters: each select holds a band index (matches the SQL band edges); sent as [i,i] only when chosen */
function vitalBandFilters(){
  const o = {};
  ['glu','sys','chol'].forEach(k => {
    const e = document.getElementById('filter_'+k);
    if(e && e.value !== 'all' && e.value !== '') o[k] = [Number(e.value), Number(e.value)];
  });
  return o;
}

async function loadPatients(){
  patients = []; baseDash = null;
  try{
    const b = await rpc('dl_bounds');
    serverBounds = { min: b.min ? String(b.min).slice(0,10) : null, max: b.max ? String(b.max).slice(0,10) : null, total: b.total || 0 };
  }catch(e){ console.error(e); alert('Could not reach the database: ' + e.message); }
}

function refreshDateSlicerBounds(){
  const lo = serverBounds.min, hi = serverBounds.max;
  dsMinIso = lo; dsMaxIso = hi;
  const box = dsEl('dateSlicer'); if(!box) return;
  box.classList.toggle('disabled', lo === null);
  if(lo === null){ dateFrom = ''; dateTo = ''; ['dsFrom','dsTo'].forEach(id => { dsEl(id).value = ''; }); dsEl('dsMinLabel').textContent = dsEl('dsMaxLabel').textContent = ''; dsEl('dsCount').textContent = t('ds-none'); return; }
  if((dateFrom && dateFrom > hi) || (dateTo && dateTo < lo)){ dateFrom = ''; dateTo = ''; }
  const span = dsIdx(hi);
  dsEl('dsMin').max = dsEl('dsMax').max = span;
  ['dsFrom','dsTo'].forEach(id => { dsEl(id).min = lo; dsEl(id).max = hi; });
  dsEl('dsMinLabel').textContent = lo; dsEl('dsMaxLabel').textContent = hi;
  dsEl('dsPresets').title = t('ds-hint');
  syncDateSlicerUi();
}
function updateDateSlicerCount(n){
  const el = dsEl('dsCount'); if(!el || dsMinIso === null) return;
  el.textContent = tf('ds-count', { n: n.toLocaleString(), total: serverBounds.total.toLocaleString() });
}

async function populateFilterOptions(){
  refreshDateSlicerBounds();
  const my = ++optsSeq, f = currentFilters();
  let o; try{ o = await rpc('dl_options', { f }); }catch(e){ console.error(e); return; }
  if(my !== optsSeq) return;
  const fill = (id, values) => { const sel = document.getElementById(id), cur = sel.value || 'all';
    sel.innerHTML = '<option value="all">All</option>' + values.map(v => `<option value="${escHtml(v)}">${escHtml(v)}</option>`).join('');
    if(values.includes(cur)) sel.value = cur; return sel; };
  const g = fill('filterGender', o.genders);
  const prevG = f.gender; if(o.has_blank){ g.insertAdjacentHTML('beforeend', '<option value="__blank__">Blank</option>'); if(prevG === '__blank__') g.value = '__blank__'; }
  fill('filterCity', o.cities); fill('filterNeighborhood', o.neighborhoods); fill('filterLocation', o.sites);
  fill('filterPractitioner', o.practitioners);
  fill('filterBmi', ['Underweight','Normal','Overweight','Obese']);
  fill('filterAgeGroup', ['0-12','13-18','19-30','31-45','46-60','60+']);
  fill('filterSkinType', ['Combination','Oily','Dry','Sensitive']);
  fill('filterChildren', ['Yes','No']);
}

function renderKpisServer(d, b){
  /* Headline = the current view: with no filter it IS the full dataset; with filters it reflects them.
     The overall figure is shown underneath only while a filter is narrowing the data. */
  const n = d.total, filtered = !!b && n !== b.total;
  const cov = n ? Math.round(d.vitals_n / n * 100) : 0;
  const ov = txt => filtered ? `Overall: ${txt}` : null;
  document.getElementById('heroTotal').textContent = serverBounds.total.toLocaleString();
  document.getElementById('heroLocations').textContent = d.locations;
  const bmiTxt = x => x != null ? Number(x).toFixed(1) : '—';
  const cards = [
    { label:t('kpi-total'), value:nf(n), sub: ov(`${nf(b && b.total)} patients`) || (d.d_min ? `${d.d_min} → ${d.d_max}` : '—'), cls:'flat', icon:'👥' },
    { label:t('kpi-avgage'), value: n ? Number(d.avg_age).toFixed(0) + ' yrs' : '—', sub: ov(`${b && b.avg_age != null ? Number(b.avg_age).toFixed(0) : '—'} yrs`) || (n ? `n = ${nf(n)}` : 'No data'), cls:'flat', icon:'🎂' },
    { label:t('kpi-avgbmi'), value: bmiTxt(d.avg_bmi), sub: ov(bmiTxt(b && b.avg_bmi)) || (d.avg_bmi != null ? bmiCategory(Number(d.avg_bmi)) + ` · n = ${nf(n)}` : 'No data'), cls: d.avg_bmi >= 25 ? 'down' : 'up', icon:'⚖️' },
    { label:t('kpi-coverage'), value: n ? cov + '%' : '—', sub: ov(`${b && b.total ? Math.round(b.vitals_n / b.total * 100) : 0}%`) || `${nf(d.vitals_n)} of ${nf(n)} screenings include gender/sugar/BP`, cls: cov < 50 ? 'down' : 'up', icon:'🩺' },
    { label:t('kpi-locations'), value:nf(d.locations), sub: ov(nf(b && b.locations)) || 'Distinct locations', cls:'flat', icon:'📍' },
    { label:t('kpi-practitioners'), value:nf(d.practitioners), sub: ov(nf(b && b.practitioners)) || 'Distinct practitioners', cls:'flat', icon:'👨‍⚕️' }
  ];
  document.getElementById('kpiRow').innerHTML = cards.map(c => `<div class="kpi-card"><div class="kpi-icon" style="background:var(--teal-light);">${c.icon}</div><div class="kpi-label">${c.label}</div><div class="kpi-value">${c.value}</div><div class="kpi-sub ${c.cls}">${c.sub}</div></div>`).join('');
  const badge = document.getElementById('demoBadge'); if(badge) badge.textContent = `n = ${n.toLocaleString()}`;
}

function renderDemographicsServer(d, b){
  const pal = { Underweight:'#3B6FD1', Normal:'#22A06B', Overweight:'#F5A623', Obese:'#E5484D', Unknown:'#B7C7C3' };
  const bl = ['Underweight','Normal','Overweight','Obese','Unknown'].filter(l => d.bmi[l]);
  destroyChart('bmi');
  charts.bmi = new Chart(document.getElementById('bmiDonut'), { type:'doughnut',
    data:{ labels:bl, datasets:[{ data:bl.map(l => d.bmi[l]), backgroundColor:bl.map(l => pal[l]), borderWidth:0 }] },
    options:{ cutout:'68%', plugins:{ legend:{ display:false } } } });
  document.getElementById('bmiLegend').innerHTML = bl.length ? bl.map(l => `<div class="legend-item"><div class="legend-dot" style="background:${pal[l]}"></div>${l} (${d.bmi[l].toLocaleString()}${b && b.bmi ? ' of ' + nf(b.bmi[l] || 0) : ''})</div>`).join('') : '<div class="legend-item">No BMI data in view</div>';

  const al = ['0-12','13-18','19-30','31-45','46-60','60+'].filter(a => d.ages[a]);
  destroyChart('age');
  charts.age = new Chart(document.getElementById('ageBar'), { type:'bar',
    data:{ labels:al, datasets:[...(b ? [ghostSet(al.map(a => (b.ages || {})[a] || 0), { borderRadius:8 })] : []), { label:'Patients (filtered)', data:al.map(a => d.ages[a]), backgroundColor:'#1F5A86', borderRadius:8, maxBarThickness:36, grouped:false, order:1 }] },
    options:{ plugins:{ legend:ghostLegend(b) }, scales:{ y:{ grid:{ color:'#EAF2F8' }, beginAtZero:true }, x:{ grid:{ display:false } } } } });

  const gp = { female:'#FF6B5C', male:'#1F5A86' }, gl = ['female','male'].filter(g => d.genders[g] !== undefined);
  const gt = gl.reduce((s, g) => s + d.genders[g], 0);
  destroyChart('gender');
  charts.gender = new Chart(document.getElementById('genderBar'), { type:'bar',
    data:{ labels:['Patients'], datasets: gl.length ? gl.map(g => ({ label:g, data:[d.genders[g]], backgroundColor:gp[g], borderRadius:8, barThickness:32 })) : [{ label:'No data', data:[0], backgroundColor:'#E5EDEB' }] },
    options:{ indexAxis:'y', responsive:true, maintainAspectRatio:false, scales:{ x:{ stacked:true, display:false }, y:{ stacked:true, display:false } }, plugins:{ legend:{ display:false } } } });
  const gs = document.getElementById('genderSubLabel'); if(gs) gs.textContent = `Male vs female — reported for ${gt.toLocaleString()} of ${d.total.toLocaleString()} patients`;
  document.getElementById('genderLegend').innerHTML = gl.length ? gl.map(g => `<div class="legend-item"><div class="legend-dot" style="background:${gp[g]}"></div>${g} — ${d.genders[g].toLocaleString()}${b && b.genders ? ' of ' + nf(b.genders[g] || 0) : ''} (${gt ? Math.round(d.genders[g] / gt * 100) : 0}%)</div>`).join('') : '<div class="legend-item">No gender data reported in view</div>';
}

function renderOperationalServer(d, b){
  const mk = (key, canvas, top, rows, distinct, label, subId, noun, btop, brows, bdistinct) => {
    const other = rows - top.reduce((s, g) => s + g.count, 0);
    const cd = other > 0 ? [...top, { label:`Other (${Math.max(distinct - top.length, 0)} ${noun})`, count:other }] : top;
    destroyChart(key);
    charts[key] = new Chart(document.getElementById(canvas), { type:'bar',
      data:{ labels:cd.map(g => g.label), datasets:[...(btop ? [ghostSet(cd.map(g => {
          if(g.label.startsWith('Other')) return Math.max(brows - btop.reduce((s, x) => s + x.count, 0), 0);
          const m = btop.find(x => x.label === g.label); return m ? m.count : null; }))] : []),
        { label, data:cd.map(g => g.count), backgroundColor:cd.map(g => g.label.startsWith('Other') ? '#B7C7C3' : '#1F5A86'), borderRadius:6, maxBarThickness:22, grouped:false, order:1 }] },
      options:{ indexAxis:'y', plugins:{ legend:ghostLegend(btop) }, scales:{ x:{ grid:{ color:'#EAF2F8' }, beginAtZero:true }, y:{ grid:{ display:false }, ticks:{ autoSkip:false, font:{ size:10 } } } } } });
    const s = document.getElementById(subId); if(s) s.textContent = `Top ${top.length} of ${distinct} distinct ${noun}` + (bdistinct != null ? ` (${nf(bdistinct)} overall)` : '');
  };
  mk('loc', 'locationBar', d.loc_top, d.loc_rows, d.locations, 'Records', 'locationSubLabel', 'locations', b && b.loc_top, b && b.loc_rows, b && b.locations);
  mk('prac', 'practitionerBar', d.prac_top, d.prac_rows, d.practitioners, 'Exams conducted', 'practitionerSubLabel', 'practitioners', b && b.prac_top, b && b.prac_rows, b && b.practitioners);
}

function renderVolumeServer(d, b){
  const ms = Object.keys(b && b.months ? Object.assign({}, b.months, d.months || {}) : (d.months || {})).sort();
  destroyChart('volume');
  charts.volume = new Chart(document.getElementById('volumeBar'), { type:'bar',
    data:{ labels:ms.map(monthLabel), datasets:[...(b && b.months ? [ghostSet(ms.map(m => b.months[m] || 0))] : []), { label:'Exams (filtered)', data:ms.map(m => (d.months || {})[m] || 0), backgroundColor:'#1F5A86', borderRadius:6, maxBarThickness:28, grouped:false, order:1 }] },
    options:{ plugins:{ legend:ghostLegend(b && b.months) }, scales:{ y:{ grid:{ color:'#EAF2F8' }, beginAtZero:true }, x:{ grid:{ display:false }, ticks:{ maxRotation:60, minRotation:60 } } } } });
}
async function renderFiltered(){
  const my = ++renderToken, f = currentFilters(), kr = document.getElementById('kpiRow');
  // cancel the previous in-flight round so rapid filter/slider changes don't pile up requests
  if(renderAbort) renderAbort.abort();
  renderAbort = new AbortController();
  const sig = renderAbort.signal;
  if(kr) kr.style.opacity = '.5';
  const st = { d:null, sampled:false, errs:[] };
  const stale = e => my !== renderToken || (e && e.name === 'AbortError');
  const fail = (what, e) => { if(stale(e)) return; console.error(what, e); st.errs.push(what + ': ' + e.message); setNote('Some data failed to load \u2014 ' + st.errs.join(' | '), true); };
  // fire everything at once; each part renders as soon as it arrives
  const pDash = rpc('dl_dashboard', { f }, sig);
  const pSample = rpc('dl_sample', { f, k:1 }, sig);
  const pPage = currentRole === 'viewer' ? Promise.resolve([]) : rpc('dl_page', { f, lim:200 }, sig);
  pDash.then(d => {
    if(my !== renderToken) return;
    st.d = d; updateDateSlicerCount(d.total); renderKpisServer(d); renderDemographicsServer(d); renderOperationalServer(d);
    if(kr) kr.style.opacity = '1';
    if(st.sampled) renderVolumeServer(d, st.b);
    /* add the unfiltered totals once they arrive (cached after the first load) */
    getBase(sig).then(b => { if(my !== renderToken) return; st.b = b; renderKpisServer(d, b); renderDemographicsServer(d, b); renderOperationalServer(d, b); if(st.sampled) renderVolumeServer(d, b); }).catch(e => { if(!stale(e)) console.error('totals', e); });
    if(currentRole !== 'viewer') document.getElementById('recordCount').textContent = d.total > 200 ? `Showing first 200 of ${d.total.toLocaleString()} records \u2014 refine filters to narrow down` : `${d.total} record${d.total !== 1 ? 's' : ''}`;
  }).catch(e => { if(!stale(e) && kr) kr.style.opacity = '1'; fail('summary', e); });
  pSample.then(sample => {
    if(my !== renderToken) return;
    renderVitalsSection(sample); renderCholesterolSection(sample); st.sampled = true;
    if(st.d) renderVolumeServer(st.d, st.b);
    setNote(`Blood sugar, blood pressure and cholesterol charts use an evenly-spaced sample of ${sample.length.toLocaleString()} records. Everything else is exact.`);
  }).catch(e => fail('vitals', e));
  pPage.then(page => { if(my === renderToken) renderTable(page); }).catch(e => fail('table', e));
  await Promise.allSettled([pDash, pSample, pPage]);
}
function getFilteredPatients(){ return []; }
function exportDataToExcel(){ alert('Excel export is not available in large-data mode yet.'); }
function deleteFilteredData(){ alert('Delete-by-filter is disabled in large-data mode. Use Delete All or delete single records.'); }

/* One-time: fill city/neighborhood in the DB from location text. Run in the console as admin: backfillGeo() */
async function backfillGeo(){ console.log('Not needed: city/neighborhood are filled by the importer.'); }
console.log('DL server-mode loaded: v20261007');
