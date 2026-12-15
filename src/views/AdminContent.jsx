import React, { useContext, useState, useEffect, useRef, useCallback } from "react";
import { AppContext } from "../context/AppContextStore";
import VillaPricingForm from "../components/VillaPricingForm";
import CompetitorListings from "../components/CompetitorListings";
import {
  getCoverFromPhotos,
  getGalleryFromPhotos,
  getSpaceSectionsFromPhotos,
} from "../utils/villaHelpers";
import {
  Save,
  Upload,
  Trash2,
  Image,
  DollarSign,
  FileText,
  Tag,
  MapPin,
  Bed,
  Bath,
  CheckCircle,
  Plus,
  X,
  Mail,
  ArrowUp,
  ArrowDown,
  Calendar,
  Lock,
  Unlock,
  Pencil,
} from "lucide-react";
import {
  consecutiveRuns,
  dayOfMonth,
  eachNight,
  firstOfMonth,
  monthGrid,
  monthParts,
  todayInVillaTz,
} from "../../lib/dates.js";

// The most days one price may be set on at once, as POST
// /api/properties/:villaId/pricing accepts (lib/validation.js MAX_PRICE_DATES).
const MAX_PICKED_DATES = 366;

const VILLA_IDS = ["sunrise", "sunset"];
const VILLA_LABELS = { sunrise: "Sunrise Villa", sunset: "Sunset Villa" };
const SPACE_OPTIONS = [
  { id: "living-room", label: "거실" },
  { id: "entry", label: "현관" },
  { id: "kitchen", label: "부엌" },
  { id: "dining", label: "식사공간" },
  { id: "bedroom", label: "침실" },
  { id: "bathroom", label: "화장실" },
  { id: "pool", label: "수영장" },
  { id: "terrace", label: "테라스" },
  { id: "balcony", label: "발코니" },
  { id: "garden", label: "정원" },
  { id: "office", label: "작업공간" },
  { id: "laundry", label: "세탁실" },
];

export default function AdminContent() {
  const {
    villaConfigs,
    villaProperties,
    updateVillaConfig,
    contactEmail,
    saveContactEmail,
    saveVillaConfigs,
    propertyPhotos,
    propertySections,
    fetchPropertyPhotos,
    addPropertyPhoto,
    removePropertyPhoto,
    addSectionPhoto,
    removeSectionPhoto,
    createPropertySection,
    removePropertySection,
    blockedDates,
    importedDates,
    blockedDatesError,
    toggleDateBlock,
    datePricing,
    fetchDatePricing,
    setPriceForDates,
    updateDatePricing,
    removeDatePricing,
    setPropertyCover,
    reorderPropertyPhotos,
    reorderPropertySections,
  } = useContext(AppContext);
  const [activeVilla, setActiveVilla] = useState("sunrise");
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [newAmenity, setNewAmenity] = useState("");
  const [customSpaceName, setCustomSpaceName] = useState("");
  const [contactDraft, setContactDraft] = useState(contactEmail);
  const [selectedGallery, setSelectedGallery] = useState(new Set());
  const coverInputRef = useRef(null);
  const galleryInputRef = useRef(null);
  const spaceInputRefs = useRef({});

  // First day of the month on display (YYYY-MM-DD), starting at the villa's month.
  const [calendarMonth, setCalendarMonth] = useState(() => firstOfMonth(todayInVillaTz()));
  const [calendarMode, setCalendarMode] = useState("block");
  // Price setting (PLAN P2-2): the days picked one by one, the last day clicked
  // (Shift+click adds the days from it), a hint under the calendar, and the
  // open price form: null, { dates } for the picked days, or { ruleId, ... }
  // to edit a saved price.
  const [pickedDates, setPickedDates] = useState(() => new Set());
  const [pickAnchor, setPickAnchor] = useState(null);
  const [pickHint, setPickHint] = useState("");
  const [pricingForm, setPricingForm] = useState(null);

  const config = villaConfigs[activeVilla];
  if (!config) {
    return (
      <div style={{ padding: "40px 0", textAlign: "center" }}>
        <p>숙소 정보를 불러오는 중...</p>
      </div>
    );
  }
  const fallbackHue = activeVilla === "sunrise" ? 140 : 200;
  const photos = propertyPhotos[activeVilla] || [];
  const coverPhoto = photos.find((p) => p.is_cover && !p.section_id) || null;
  const galleryPhotos = photos.filter((p) => !p.is_cover && !p.section_id);
  const coverSrc = coverPhoto?.image_url || (() => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600"><defs><linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" style="stop-color:hsl(${fallbackHue},35%,25%)"/><stop offset="100%" style="stop-color:hsl(${fallbackHue + 40},45%,45%)"/></linearGradient></defs><rect width="800" height="600" fill="url(#g)"/><text x="400" y="300" text-anchor="middle" fill="rgba(255,255,255,0.6)" font-family="Georgia,serif" font-size="28">${config?.name || "Villa"}</text></svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  })();
  const activeSections = propertySections[activeVilla] || [];

  const showSaved = () => {
    setSaveError("");
    setSaved(true);
    setStatusMessage("DB에 변경사항이 정상적으로 반영되었습니다.");
    setTimeout(() => {
      setSaved(false);
      setStatusMessage("");
    }, 3000);
  };

  const showSaveError = (message) => {
    setSaved(false);
    setSaveError(message);
    setStatusMessage(message);
    setTimeout(() => {
      setSaveError("");
      setStatusMessage("");
    }, 4000);
  };

  // ── Price setting (PLAN P2-2) ──
  // A night has at most one price rule; the server answers 409 for days that
  // already have one, so those days are not picked here.
  const today = todayInVillaTz();
  const villaPriceRules = datePricing[activeVilla] || [];
  const priceRuleOn = (date) => villaPriceRules.find((rule) => date >= rule.start_date && date <= rule.end_date);
  const shortDate = (date) =>
    `${date.slice(0, 4) === today.slice(0, 4) ? "" : `${date.slice(0, 4)}/`}${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
  const describeRuns = (dates) =>
    consecutiveRuns(dates)
      .map((run) => (run.startDate === run.endDate ? shortDate(run.startDate) : `${shortDate(run.startDate)}~${shortDate(run.endDate)}`))
      .join(", ");

  const clearPicked = () => {
    setPickedDates(new Set());
    setPickAnchor(null);
    setPickHint("");
  };

  // A click picks or unpicks the day; Shift+click picks every day from the
  // last day clicked, leaving out days that already have a price.
  const pickDay = (date, withRange) => {
    if (priceRuleOn(date)) {
      setPickHint(`${shortDate(date)}에는 이미 가격이 있습니다. 아래 목록에서 수정하거나 삭제하세요.`);
      return;
    }
    const next = new Set(pickedDates);
    let skipped = 0;
    if (withRange && pickAnchor && pickAnchor !== date) {
      const [from, to] = pickAnchor < date ? [pickAnchor, date] : [date, pickAnchor];
      for (const day of [...eachNight(from, to), to]) {
        if (day < today) continue;
        if (priceRuleOn(day)) skipped += 1;
        else next.add(day);
      }
    } else if (next.has(date)) {
      next.delete(date);
    } else {
      next.add(date);
    }
    if (next.size > MAX_PICKED_DATES) {
      setPickHint(`한 번에 ${MAX_PICKED_DATES}일까지 고를 수 있습니다.`);
      return;
    }
    setPickedDates(next);
    setPickAnchor(date);
    setPickHint(skipped > 0 ? `이미 가격이 있는 ${skipped}일은 빼고 골랐습니다.` : "");
  };

  const openPickedForm = () =>
    setPricingForm({ dates: [...pickedDates].sort(), price: "", label: "", error: "", saving: false });
  const openRuleForm = (rule) =>
    setPricingForm({
      ruleId: rule.id,
      startDate: rule.start_date,
      endDate: rule.end_date,
      price: String(Number(rule.price_per_night)),
      label: rule.label || "",
      error: "",
      saving: false,
    });
  const editPricingForm = (changes) => setPricingForm((form) => form && { ...form, ...changes, error: "" });

  const savePricingForm = async () => {
    const form = pricingForm;
    const price = Number(form.price);
    if (form.price === "" || !Number.isFinite(price)) {
      editPricingForm({ error: "1박 요금을 입력해 주세요." });
      return;
    }
    setPricingForm({ ...form, saving: true, error: "" });
    const fields = { pricePerNight: price, label: form.label };
    const result = form.ruleId
      ? await updateDatePricing(activeVilla, form.ruleId, { ...fields, startDate: form.startDate, endDate: form.endDate })
      : await setPriceForDates(activeVilla, form.dates, fields.pricePerNight, fields.label);
    if (!result.ok) {
      setPricingForm((current) => current && { ...current, saving: false, error: result.message });
      return;
    }
    setPricingForm(null);
    if (!form.ruleId) clearPicked();
    showSaved();
  };

  const removePriceRule = async (rule) => {
    const price = Number(rule.price_per_night);
    if (!window.confirm(`${rule.start_date} ~ ${rule.end_date} 1박 $${price} 가격을 삭제할까요?`)) return;
    const result = await removeDatePricing(activeVilla, rule.id);
    if (result.ok) showSaved();
    else showSaveError(result.message);
  };

  useEffect(() => {
    fetchPropertyPhotos(activeVilla);
    fetchDatePricing(activeVilla);
  }, [activeVilla, fetchPropertyPhotos, fetchDatePricing]);

  useEffect(() => {
    setSelectedGallery(new Set());
  }, [activeVilla, (propertyPhotos[activeVilla] || []).length]);

  useEffect(() => {
    setContactDraft(contactEmail);
  }, [contactEmail]);

  const handleFieldChange = (field, value) => {
    updateVillaConfig(activeVilla, { [field]: value });
  };

  const toggleGallerySelection = (index) => {
    setSelectedGallery((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const clearGallerySelection = () => setSelectedGallery(new Set());

  const deleteSelectedGalleryImages = async () => {
    const toDelete = [...selectedGallery].map((i) => galleryPhotos[i]);
    for (const photo of toDelete) {
      if (photo?.id) {
        await removePropertyPhoto(activeVilla, photo.id);
      }
    }
    clearGallerySelection();
  };

  const handleSaveAll = async () => {
    setSaving(true);
    setSaveError("");
    setSaved(false);
    setStatusMessage("저장 중...");
    try {
      const success = await saveVillaConfigs(villaConfigs);
      if (success) {
        saveContactEmail(contactDraft);
        showSaved();
      } else {
        showSaveError(
          "DB 저장에 실패했습니다. 네트워크 또는 서버를 확인하세요.",
        );
      }
    } catch (error) {
      console.error(error);
      showSaveError(error.message || "DB 저장 중 오류가 발생했습니다.");
    } finally {
      setSaving(false);
    }
  };

  const readFileAsBase64 = (file) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });

  const compressImage = async (file, maxWidth = 1920, quality = 0.8) => {
    return new Promise((resolve) => {
      const img = new window.Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        let { width, height } = img;
        if (width > maxWidth) {
          height = Math.round((height * maxWidth) / width);
          width = maxWidth;
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        readFileAsBase64(file).then(resolve);
      };
      img.src = url;
    });
  };

  const handleCoverUpload = async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;

    const [coverFile, ...extraFiles] = files;
    setStatusMessage("대표 사진 업로드 중...");
    const coverBase64 = await compressImage(coverFile);
    await addPropertyPhoto(activeVilla, coverBase64, true);

    if (extraFiles.length > 0) {
      setStatusMessage(`갤러리 사진 ${extraFiles.length}장 업로드 중...`);
      for (const file of extraFiles) {
        const base64 = await compressImage(file);
        await addPropertyPhoto(activeVilla, base64, false);
      }
    }

    await fetchPropertyPhotos(activeVilla);
    setStatusMessage("");
    e.target.value = "";
  };

  const handleGalleryUpload = async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;

    setStatusMessage(`갤러리 사진 ${files.length}장 업로드 중...`);
    for (const file of files) {
      const base64 = await compressImage(file);
      await addPropertyPhoto(activeVilla, base64, false);
    }

    await fetchPropertyPhotos(activeVilla);
    setStatusMessage("");
    e.target.value = "";
  };

  const moveGalleryPhoto = async (index, direction) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= galleryPhotos.length) return;

    const reordered = [...galleryPhotos];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIndex, 0, moved);

    const photoIds = reordered.map((p) => p.id);
    try {
      const ok = await reorderPropertyPhotos(activeVilla, photoIds);
      if (!ok) {
        showSaveError("갤러리 사진 정렬에 실패했습니다. 다시 시도해 주세요.");
      }
    } catch (error) {
      console.error("Failed to reorder photos:", error);
      showSaveError("갤러리 사진 정렬 중 오류가 발생했습니다.");
    }
  };

  const makeGalleryCover = async (photoId) => {
    try {
      setStatusMessage("대표 사진을 변경하는 중...");
      const ok = await setPropertyCover(activeVilla, photoId);
      if (ok) {
        setStatusMessage("");
        showSaved();
      } else {
        setStatusMessage("");
        showSaveError("대표 사진 변경에 실패했습니다. 다시 시도해 주세요.");
      }
    } catch (error) {
      console.error("Failed to set cover:", error);
      setStatusMessage("");
      showSaveError("대표 사진 변경 중 오류가 발생했습니다.");
    }
  };

  const handleSpaceToggle = async (spaceOption) => {
    const exists = activeSections.find(
      (section) => section.section_key === spaceOption.id,
    );

    if (exists) {
      await removePropertySection(activeVilla, exists.id);
    } else {
      await createPropertySection(activeVilla, spaceOption.id, spaceOption.label);
    }
  };

  const addCustomSpaceSection = async () => {
    const trimmedName = customSpaceName.trim();
    if (!trimmedName) return;

    const exists = activeSections.some(
      (section) => section.section_name === trimmedName,
    );
    if (exists) {
      setCustomSpaceName("");
      return;
    }

    await createPropertySection(activeVilla, `custom-${Date.now()}`, trimmedName);
    setCustomSpaceName("");
  };

  const moveSpaceSection = async (index, direction) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= activeSections.length) return;

    const reordered = [...activeSections];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIndex, 0, moved);

    const sectionIds = reordered.map((s) => s.id);
    try {
      const ok = await reorderPropertySections(activeVilla, sectionIds);
      if (!ok) {
        showSaveError("섹션 순서 변경에 실패했습니다. 다시 시도해 주세요.");
      }
    } catch (error) {
      console.error("Failed to reorder sections:", error);
      showSaveError("섹션 순서 변경 중 오류가 발생했습니다.");
    }
  };

  const handleSpaceImageUpload = async (sectionId, e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;

    setStatusMessage(`공간 사진 ${files.length}장 업로드 중...`);
    for (const file of files) {
      const base64 = await compressImage(file);
      await addSectionPhoto(activeVilla, sectionId, base64);
    }

    setStatusMessage("");
    e.target.value = "";
  };

  const removeSpacePhoto = async (sectionId, photoId) => {
    await removeSectionPhoto(activeVilla, sectionId, photoId);
  };

  const removeGalleryImage = async (photoId) => {
    await removePropertyPhoto(activeVilla, photoId);
  };

  const removeCoverImage = async () => {
    if (coverPhoto) {
      await removePropertyPhoto(activeVilla, coverPhoto.id);
    }
  };

  const addAmenity = () => {
    const trimmed = newAmenity.trim();
    if (!trimmed) return;
    const amenities = [...(config.amenities || []), trimmed];
    updateVillaConfig(activeVilla, { amenities });
    setNewAmenity("");
  };

  const removeAmenity = (index) => {
    const amenities = (config.amenities || []).filter((_, i) => i !== index);
    updateVillaConfig(activeVilla, { amenities });
  };

  return (
    <div className="animate-fade-in">
      {/* Success Banner */}
      {(saved || saveError || statusMessage) && (
        <div
          style={{
            backgroundColor: saved
              ? "rgba(19, 46, 39, 0.1)"
              : "rgba(231, 76, 60, 0.1)",
            borderLeft: `4px solid ${saved ? "var(--primary)" : "var(--danger)"}`,
            color: saved ? "var(--primary)" : "var(--danger)",
            padding: "12px 16px",
            borderRadius: "var(--border-radius-sm)",
            fontSize: "14px",
            marginBottom: "24px",
            display: "flex",
            alignItems: "center",
            gap: "8px",
            fontWeight: "600",
          }}
        >
          <CheckCircle size={18} />
          {statusMessage ||
            (saved
              ? "DB에 변경사항이 커밋되었습니다. 사용자 화면에 즉시 반영됩니다."
              : saveError)}
        </div>
      )}

      {/* Villa Selector */}
      <div className="flex gap-2" style={{ marginBottom: "28px" }}>
        {VILLA_IDS.map((id) => (
          <button
            key={id}
            className="btn btn-secondary"
            onClick={() => { setActiveVilla(id); clearPicked(); setPricingForm(null); }}
            style={{
              flex: 1,
              maxWidth: "220px",
              padding: "12px 20px",
              fontSize: "14px",
              backgroundColor:
                activeVilla === id ? "var(--primary)" : "transparent",
              color: activeVilla === id ? "#fff" : "var(--primary)",
              borderColor: "var(--primary)",
            }}
          >
            {VILLA_LABELS[id]}
          </button>
        ))}
      </div>

      {/* Calendar Management Section */}
      <div className="card" style={{ padding: "28px", marginBottom: "20px" }}>
        <h3
          style={{
            fontSize: "18px",
            marginBottom: "20px",
            display: "flex",
            alignItems: "center",
            gap: "8px",
            borderBottom: "1px solid var(--gray-200)",
            paddingBottom: "12px",
          }}
        >
          <Calendar size={18} style={{ color: "var(--secondary)" }} />
          캘린더 관리
        </h3>

        <div className="flex gap-2" style={{ marginBottom: "20px" }}>
          <button
            className="btn btn-secondary"
            onClick={() => { setCalendarMode("block"); clearPicked(); }}
            style={{
              padding: "8px 16px",
              fontSize: "13px",
              backgroundColor: calendarMode === "block" ? "var(--primary)" : "transparent",
              color: calendarMode === "block" ? "#fff" : "var(--primary)",
              borderColor: "var(--primary)",
              display: "flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            <Lock size={14} /> 날짜 블록
          </button>
          <button
            className="btn btn-secondary"
            onClick={() => { setCalendarMode("pricing"); clearPicked(); }}
            style={{
              padding: "8px 16px",
              fontSize: "13px",
              backgroundColor: calendarMode === "pricing" ? "var(--secondary)" : "transparent",
              color: calendarMode === "pricing" ? "#fff" : "var(--secondary)",
              borderColor: "var(--secondary)",
              display: "flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            <DollarSign size={14} /> 가격 설정
          </button>
        </div>

        {calendarMode === "pricing" && (
          <div
            style={{
              padding: "12px 16px",
              borderRadius: "8px",
              backgroundColor: "rgba(37, 99, 235, 0.08)",
              border: "1px solid rgba(37, 99, 235, 0.2)",
              marginBottom: "16px",
              display: "flex",
              alignItems: "center",
              gap: "12px",
              flexWrap: "wrap",
              fontSize: "13px",
            }}
          >
            {pickedDates.size === 0 ? (
              <span style={{ color: "var(--gray-500)" }}>
                가격을 정할 날짜를 눌러 고르세요. Shift+클릭하면 마지막으로 누른 날부터 그날까지 한 번에 고릅니다.
              </span>
            ) : (
              <>
                <span style={{ flex: "1 1 200px" }}>
                  선택한 <strong>{pickedDates.size}일</strong>
                  <span style={{ color: "var(--gray-500)", marginLeft: "8px" }}>{describeRuns([...pickedDates])}</span>
                </span>
                <button
                  className="btn btn-primary"
                  onClick={openPickedForm}
                  style={{ padding: "6px 14px", fontSize: "13px" }}
                >
                  선택한 {pickedDates.size}일에 가격 설정
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={clearPicked}
                  style={{ padding: "6px 12px", fontSize: "13px", display: "flex", alignItems: "center", gap: "4px" }}
                >
                  <X size={14} /> 선택 해제
                </button>
              </>
            )}
            {pickHint && (
              <span role="status" style={{ flexBasis: "100%", color: "var(--accent)", fontSize: "12px" }}>
                {pickHint}
              </span>
            )}
          </div>
        )}

        {calendarMode === "block" && blockedDatesError && (
          <div
            role="alert"
            style={{
              marginBottom: "16px",
              padding: "10px 14px",
              borderRadius: "10px",
              backgroundColor: "rgba(231, 111, 81, 0.12)",
              color: "var(--accent)",
              fontSize: "13px",
              border: "1px solid rgba(231, 111, 81, 0.2)",
            }}
          >
            {blockedDatesError}
          </div>
        )}

        {/* Month Navigation */}
        <div className="flex align-center justify-between" style={{ marginBottom: "16px" }}>
          <button
            onClick={() => setCalendarMonth(firstOfMonth(calendarMonth, -1))}
            className="btn btn-secondary"
            style={{ padding: "4px 8px", borderRadius: "6px" }}
          >
            &larr;
          </button>
          <strong style={{ fontSize: "14.5px" }}>
            {monthParts(calendarMonth).year}년 {monthParts(calendarMonth).month}월
          </strong>
          <button
            onClick={() => setCalendarMonth(firstOfMonth(calendarMonth, 1))}
            className="btn btn-secondary"
            style={{ padding: "4px 8px", borderRadius: "6px" }}
          >
            &rarr;
          </button>
        </div>

        {/* Weekday Headers */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(7, 1fr)",
            textAlign: "center",
            fontWeight: "bold",
            color: "var(--gray-500)",
            fontSize: "11px",
            textTransform: "uppercase",
            marginBottom: "8px",
          }}
        >
          {["일", "월", "화", "수", "목", "금", "토"].map((d) => (
            <div key={d}>{d}</div>
          ))}
        </div>

        {/* Days Grid */}
        {(() => {
          // Days are YYYY-MM-DD strings, which compare in date order.
          const days = monthGrid(calendarMonth);
          const villaBlocks = blockedDates[activeVilla] || [];
          // Nights booked on other channels (PLAN P1-7): not unblockable here.
          const villaImported = importedDates[activeVilla] || {};
          const isDateBlocked = (ds) => villaBlocks.includes(ds);

          const handleDayClick = (day, event) => {
            const ds = day.date;
            if (ds < today) return;

            if (calendarMode === "block") {
              if (villaImported[ds] && !isDateBlocked(ds)) return;
              toggleDateBlock(activeVilla, ds);
            } else {
              pickDay(ds, event.shiftKey);
            }
          };

          return (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: "4px", textAlign: "center" }}>
              {days.map((day) => {
                const blocked = isDateBlocked(day.date);
                const channel = villaImported[day.date];
                const pricing = priceRuleOn(day.date);
                const picked = calendarMode === "pricing" && pickedDates.has(day.date);
                const past = day.date < today;

                let bg = "transparent";
                let color = "var(--neutral-dark)";
                let fontWeight = "normal";

                if (picked) {
                  bg = "var(--secondary)";
                  color = "#fff";
                  fontWeight = "700";
                } else if (!day.isCurrentMonth) {
                  color = "var(--gray-300)";
                } else if (blocked) {
                  bg = "var(--primary)";
                  color = "#fff";
                } else if (channel) {
                  bg = "rgba(37, 99, 235, 0.08)";
                  color = "#1D4ED8";
                } else if (pricing) {
                  bg = "rgba(37, 99, 235, 0.15)";
                  color = "var(--secondary)";
                  fontWeight = "600";
                }

                return (
                  <button
                    key={day.date}
                    onClick={(event) => handleDayClick(day, event)}
                    aria-pressed={calendarMode === "pricing" ? picked : undefined}
                    disabled={past}
                    title={channel ? `Booked on ${channel} (imported; cancel it on that channel)` : undefined}
                    style={{
                      height: "44px",
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: bg,
                      color: color,
                      border: channel && !blocked && day.isCurrentMonth
                          ? "1px dashed #2563EB"
                          : "1px solid transparent",
                      borderRadius: "var(--border-radius-sm)",
                      fontSize: "13px",
                      fontWeight,
                      cursor: past ? "not-allowed" : "pointer",
                      transition: "all 0.15s ease",
                      position: "relative",
                    }}
                  >
                    <span>{dayOfMonth(day.date)}</span>
                    {pricing && day.isCurrentMonth && !blocked && (
                      <span style={{ fontSize: "9px", lineHeight: 1, marginTop: "1px" }}>
                        ${pricing.price_per_night}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          );
        })()}

        {/* Legend */}
        <div
          style={{
            display: "flex",
            gap: "16px",
            marginTop: "20px",
            fontSize: "11px",
            color: "var(--gray-800)",
            justifyContent: "center",
            borderTop: "1px solid var(--gray-200)",
            paddingTop: "12px",
            flexWrap: "wrap",
          }}
        >
          <span className="flex align-center gap-1">
            <span style={{ width: "10px", height: "10px", backgroundColor: "var(--primary)", borderRadius: "2px" }} /> 블록됨
          </span>
          <span className="flex align-center gap-1">
            <span style={{ width: "10px", height: "10px", backgroundColor: "rgba(37, 99, 235, 0.15)", border: "1px solid var(--secondary)", borderRadius: "2px" }} /> 가격 설정됨
          </span>
          <span className="flex align-center gap-1">
            <span style={{ width: "10px", height: "10px", backgroundColor: "var(--secondary)", borderRadius: "2px" }} /> 선택됨
          </span>
        </div>

        {/* Price form: the picked days, or a saved price being edited */}
        {pricingForm && (
          <div
            style={{
              position: "fixed",
              inset: 0,
              backgroundColor: "rgba(0,0,0,0.4)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              zIndex: 9999,
            }}
            onClick={() => !pricingForm.saving && setPricingForm(null)}
          >
            <div
              className="card"
              role="dialog"
              aria-label={pricingForm.ruleId ? "가격 수정" : "가격 설정"}
              style={{ padding: "28px", width: "400px", maxWidth: "90vw" }}
              onClick={(e) => e.stopPropagation()}
            >
              <h3 style={{ fontSize: "16px", marginBottom: "16px" }}>{pricingForm.ruleId ? "가격 수정" : "가격 설정"}</h3>
              {pricingForm.ruleId ? (
                <div className="flex gap-2">
                  <div className="form-group" style={{ flex: 1 }}>
                    <label>시작일</label>
                    <input
                      type="date"
                      className="form-control"
                      value={pricingForm.startDate}
                      onChange={(e) => editPricingForm({ startDate: e.target.value })}
                    />
                  </div>
                  <div className="form-group" style={{ flex: 1 }}>
                    <label>마지막 날 (포함)</label>
                    <input
                      type="date"
                      className="form-control"
                      min={pricingForm.startDate}
                      value={pricingForm.endDate}
                      onChange={(e) => editPricingForm({ endDate: e.target.value })}
                    />
                  </div>
                </div>
              ) : (
                <p style={{ fontSize: "13px", color: "var(--gray-500)", marginBottom: "16px", lineHeight: 1.5 }}>
                  선택한 <strong style={{ color: "var(--neutral-dark)" }}>{pricingForm.dates.length}일</strong>의 1박 요금을 정합니다.
                  <br />
                  {describeRuns(pricingForm.dates)}
                  {consecutiveRuns(pricingForm.dates).length > 1 && (
                    <>
                      <br />
                      이어진 날짜끼리 묶어 {consecutiveRuns(pricingForm.dates).length}개의 가격으로 저장됩니다.
                    </>
                  )}
                </p>
              )}
              <div className="form-group">
                <label>1박 요금 (USD)</label>
                <input
                  type="number"
                  className="form-control"
                  min="1"
                  step="0.01"
                  value={pricingForm.price}
                  onChange={(e) => editPricingForm({ price: e.target.value })}
                  placeholder="예: 250"
                />
              </div>
              <div className="form-group" style={{ marginBottom: "20px" }}>
                <label>라벨 (선택)</label>
                <input
                  type="text"
                  className="form-control"
                  maxLength={80}
                  value={pricingForm.label}
                  onChange={(e) => editPricingForm({ label: e.target.value })}
                  placeholder="예: 성수기, 연말 특가"
                />
              </div>
              {pricingForm.error && (
                <div
                  role="alert"
                  style={{
                    marginBottom: "16px",
                    padding: "10px 14px",
                    borderRadius: "10px",
                    backgroundColor: "rgba(231, 111, 81, 0.12)",
                    color: "var(--accent)",
                    fontSize: "13px",
                    border: "1px solid rgba(231, 111, 81, 0.2)",
                  }}
                >
                  {pricingForm.error}
                </div>
              )}
              <div className="flex gap-2">
                <button className="btn btn-primary" style={{ flex: 1 }} disabled={pricingForm.saving} onClick={savePricingForm}>
                  {pricingForm.saving ? "저장 중..." : "저장"}
                </button>
                <button className="btn btn-secondary" disabled={pricingForm.saving} onClick={() => setPricingForm(null)}>
                  취소
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Saved prices */}
        {villaPriceRules.length > 0 && (
          <div style={{ marginTop: "20px", borderTop: "1px solid var(--gray-200)", paddingTop: "16px" }}>
            <h4 style={{ fontSize: "14px", marginBottom: "12px", color: "var(--gray-700)" }}>설정된 가격</h4>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {villaPriceRules.map((entry) => (
                <div
                  key={entry.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    padding: "10px 14px",
                    borderRadius: "8px",
                    backgroundColor: "rgba(37, 99, 235, 0.05)",
                    border: "1px solid rgba(37, 99, 235, 0.15)",
                    fontSize: "13px",
                  }}
                >
                  <div>
                    <strong style={{ color: "var(--secondary)" }}>${Number(entry.price_per_night)}/박</strong>
                    <span style={{ color: "var(--gray-500)", marginLeft: "8px" }}>
                      {entry.start_date === entry.end_date ? entry.start_date : `${entry.start_date} ~ ${entry.end_date}`}
                    </span>
                    {entry.label && (
                      <span style={{ marginLeft: "8px", fontSize: "11px", color: "var(--gray-500)" }}>
                        ({entry.label})
                      </span>
                    )}
                  </div>
                  <div className="flex gap-1">
                    {entry.end_date >= today && (
                      <button
                        onClick={() => openRuleForm(entry)}
                        title="수정"
                        aria-label={`${entry.start_date} ~ ${entry.end_date} 가격 수정`}
                        style={{ background: "none", border: "none", color: "var(--secondary)", cursor: "pointer", padding: "4px" }}
                      >
                        <Pencil size={14} />
                      </button>
                    )}
                    <button
                      onClick={() => removePriceRule(entry)}
                      title="삭제"
                      aria-label={`${entry.start_date} ~ ${entry.end_date} 가격 삭제`}
                      style={{ background: "none", border: "none", color: "var(--danger)", cursor: "pointer", padding: "4px" }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Other channels' listings like this villa, against its prices (PLAN P2-6). */}
      <CompetitorListings villaId={activeVilla} villaName={VILLA_LABELS[activeVilla] || activeVilla} />

      <div className="grid grid-cols-2 gap-4" style={{ alignItems: "start" }}>
        {/* Left: Basic Info & Pricing */}
        <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
          {/* Basic Info Card */}
          <div className="card" style={{ padding: "28px" }}>
            <h3
              style={{
                fontSize: "18px",
                marginBottom: "20px",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                borderBottom: "1px solid var(--gray-200)",
                paddingBottom: "12px",
              }}
            >
              <FileText size={18} style={{ color: "var(--secondary)" }} /> 기본
              정보
            </h3>

            <div className="form-group">
              <label>숙소 이름</label>
              <input
                type="text"
                className="form-control"
                value={config.name}
                onChange={(e) => handleFieldChange("name", e.target.value)}
              />
            </div>

            <div className="form-group">
              <label
                style={{ display: "flex", alignItems: "center", gap: "6px" }}
              >
                <Tag size={14} /> 태그라인 (카드 배지)
              </label>
              <input
                type="text"
                className="form-control"
                value={config.tagline}
                onChange={(e) => handleFieldChange("tagline", e.target.value)}
                placeholder="예: Traditional Teak & Lush Garden"
              />
            </div>

            {/* Prices and the guest limit live in properties (PLAN P2-1) and
                are saved on their own, not with the rest of this form. */}
            <VillaPricingForm
              key={`${activeVilla}|${villaProperties[activeVilla] ? "loaded" : "loading"}`}
              villaId={activeVilla}
            />

            <div className="form-group">
              <label
                style={{ display: "flex", alignItems: "center", gap: "6px" }}
              >
                <MapPin size={14} /> 위치
              </label>
              <input
                type="text"
                className="form-control"
                value={config.location}
                onChange={(e) => handleFieldChange("location", e.target.value)}
              />
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: "12px",
              }}
            >
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label
                  style={{ display: "flex", alignItems: "center", gap: "4px" }}
                >
                  <Bed size={13} /> 방 개수
                </label>
                <input
                  type="number"
                  className="form-control"
                  min="1"
                  value={config.bedrooms}
                  onChange={(e) =>
                    handleFieldChange("bedrooms", parseInt(e.target.value) || 1)
                  }
                />
              </div>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label
                  style={{ display: "flex", alignItems: "center", gap: "4px" }}
                >
                  <Bath size={13} /> 화장실 개수
                </label>
                <input
                  type="text"
                  className="form-control"
                  value={config.baths}
                  onChange={(e) => handleFieldChange("baths", e.target.value)}
                />
              </div>
            </div>

            <div
              className="form-group"
              style={{ marginTop: "12px", marginBottom: 0 }}
            >
              <label>수영장 유형</label>
              <input
                type="text"
                className="form-control"
                value={config.poolType}
                onChange={(e) => handleFieldChange("poolType", e.target.value)}
                placeholder="예: Private Pool"
              />
            </div>
          </div>

          {/* Descriptions Card */}
          <div className="card" style={{ padding: "28px" }}>
            <h3
              style={{
                fontSize: "18px",
                marginBottom: "20px",
                borderBottom: "1px solid var(--gray-200)",
                paddingBottom: "12px",
              }}
            >
              숙소 설명
            </h3>

            <div className="form-group">
              <label>짧은 설명 (목록 카드용)</label>
              <textarea
                className="form-control"
                rows={3}
                value={config.shortDescription}
                onChange={(e) =>
                  handleFieldChange("shortDescription", e.target.value)
                }
              />
            </div>

            <div className="form-group" style={{ marginBottom: 0 }}>
              <label>상세 설명 (상세 페이지용)</label>
              <textarea
                className="form-control"
                rows={6}
                value={config.description}
                onChange={(e) =>
                  handleFieldChange("description", e.target.value)
                }
              />
            </div>
          </div>

          {/* Amenities Card */}
          <div className="card" style={{ padding: "28px" }}>
            <h3
              style={{
                fontSize: "18px",
                marginBottom: "20px",
                borderBottom: "1px solid var(--gray-200)",
                paddingBottom: "12px",
              }}
            >
              편의시설
            </h3>

            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "8px",
                marginBottom: "16px",
              }}
            >
              {(config.amenities || []).map((amenity, i) => (
                <span
                  key={i}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    padding: "6px 12px",
                    backgroundColor: "var(--gray-100)",
                    borderRadius: "20px",
                    fontSize: "13px",
                    color: "var(--primary)",
                  }}
                >
                  {amenity}
                  <button
                    onClick={() => removeAmenity(i)}
                    style={{ color: "var(--accent)", display: "flex" }}
                  >
                    <X size={14} />
                  </button>
                </span>
              ))}
            </div>

            <div className="flex gap-2">
              <input
                type="text"
                className="form-control"
                value={newAmenity}
                onChange={(e) => setNewAmenity(e.target.value)}
                onKeyDown={(e) =>
                  e.key === "Enter" && (e.preventDefault(), addAmenity())
                }
                placeholder="편의시설 추가..."
                style={{ flex: 1 }}
              />
              <button
                className="btn btn-secondary"
                onClick={addAmenity}
                style={{ padding: "0 16px" }}
              >
                <Plus size={16} />
              </button>
            </div>
          </div>
        </div>

        {/* Right: Photos & Contact */}
        <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
          {/* Villa Specs & Spaces */}
          <div className="card" style={{ padding: "28px" }}>
            <h3
              style={{
                fontSize: "18px",
                marginBottom: "12px",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                borderBottom: "1px solid var(--gray-200)",
                paddingBottom: "12px",
              }}
            >
              <Image size={18} style={{ color: "var(--secondary)" }} /> 빌라
              스펙 확인
            </h3>
            <p
              style={{
                fontSize: "13px",
                color: "var(--gray-500)",
                marginBottom: "16px",
              }}
            >
              먼저 빌라의 공간을 선택해 주세요. 선택한 공간별로 사진을 업로드할
              수 있습니다.
            </p>

            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "8px",
                marginBottom: "12px",
              }}
            >
              {SPACE_OPTIONS.map((spaceOption) => {
                const selected = activeSections.some(
                  (section) => section.section_key === spaceOption.id,
                );
                return (
                  <button
                    key={spaceOption.id}
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => handleSpaceToggle(spaceOption)}
                    style={{
                      padding: "8px 12px",
                      fontSize: "13px",
                      backgroundColor: selected
                        ? "var(--primary)"
                        : "transparent",
                      color: selected ? "#fff" : "var(--primary)",
                      borderColor: "var(--primary)",
                    }}
                  >
                    {spaceOption.label}
                  </button>
                );
              })}
            </div>

            <div className="flex gap-2" style={{ marginBottom: "16px" }}>
              <input
                type="text"
                className="form-control"
                value={customSpaceName}
                onChange={(e) => setCustomSpaceName(e.target.value)}
                onKeyDown={(e) =>
                  e.key === "Enter" &&
                  (e.preventDefault(), addCustomSpaceSection())
                }
                placeholder="기타 공간 이름 입력"
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className="btn btn-secondary"
                onClick={addCustomSpaceSection}
                style={{ padding: "0 16px" }}
              >
                <Plus size={16} />
              </button>
            </div>

            {activeSections.length > 0 ? (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "12px",
                }}
              >
                {activeSections.map((section, index) => (
                  <div
                    key={section.id}
                    style={{
                      border: "1px solid var(--gray-200)",
                      borderRadius: "var(--border-radius-sm)",
                      padding: "12px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                        marginBottom: "10px",
                      }}
                    >
                      <strong style={{ fontSize: "14px" }}>
                        {section.section_name}
                      </strong>
                      <div style={{ display: "flex", gap: "6px" }}>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => moveSpaceSection(index, -1)}
                          style={{ padding: "4px 8px" }}
                        >
                          <ArrowUp size={14} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => moveSpaceSection(index, 1)}
                          style={{ padding: "4px 8px" }}
                        >
                          <ArrowDown size={14} />
                        </button>
                      </div>
                    </div>

                    <input
                      ref={(el) => {
                        spaceInputRefs.current[section.id] = el;
                      }}
                      type="file"
                      accept="image/*"
                      multiple
                      onChange={(e) => handleSpaceImageUpload(section.id, e)}
                      style={{ display: "none" }}
                    />

                    <div
                      style={{
                        display: "flex",
                        gap: "8px",
                        marginBottom: "10px",
                      }}
                    >
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() =>
                          spaceInputRefs.current[section.id]?.click()
                        }
                        style={{
                          flex: 1,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          gap: "6px",
                        }}
                      >
                        <Upload size={14} /> 사진 추가
                      </button>
                    </div>

                    {(section.photos || []).length > 0 ? (
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "1fr 1fr",
                          gap: "8px",
                        }}
                      >
                        {(section.photos || []).map((photo, photoIndex) => (
                          <div
                            key={photo.id || photoIndex}
                            style={{
                              position: "relative",
                              height: "90px",
                              borderRadius: "var(--border-radius-sm)",
                              overflow: "hidden",
                            }}
                          >
                            <img
                              src={photo.image_url || photo}
                              alt={`${section.section_name} ${photoIndex + 1}`}
                              style={{
                                width: "100%",
                                height: "100%",
                                objectFit: "cover",
                              }}
                            />
                            <button
                              type="button"
                              onClick={() =>
                                removeSpacePhoto(section.id, photo.id)
                              }
                              style={{
                                position: "absolute",
                                top: "4px",
                                right: "4px",
                                backgroundColor: "rgba(231, 111, 81, 0.9)",
                                color: "#fff",
                                borderRadius: "50%",
                                width: "24px",
                                height: "24px",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              <X size={12} />
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p
                        style={{
                          fontSize: "12px",
                          color: "var(--gray-500)",
                          margin: 0,
                        }}
                      >
                        이 공간에 업로드된 사진이 없습니다.
                      </p>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p
                style={{
                  fontSize: "13px",
                  color: "var(--gray-500)",
                  margin: 0,
                  padding: "12px 0",
                }}
              >
                아직 선택된 공간이 없습니다. 위에서 공간을 선택해 주세요.
              </p>
            )}
          </div>

          {/* Cover Photo */}
          <div className="card" style={{ padding: "28px" }}>
            <h3
              style={{
                fontSize: "18px",
                marginBottom: "20px",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                borderBottom: "1px solid var(--gray-200)",
                paddingBottom: "12px",
              }}
            >
              <Image size={18} style={{ color: "var(--secondary)" }} /> 대표
              사진
            </h3>

            <div
              style={{
                height: "220px",
                borderRadius: "var(--border-radius-md)",
                overflow: "hidden",
                marginBottom: "16px",
                position: "relative",
                border: "2px dashed var(--gray-300)",
              }}
            >
              <img
                src={coverSrc}
                alt="Cover"
                style={{ width: "100%", height: "100%", objectFit: "cover" }}
              />
            </div>

            <input
              ref={coverInputRef}
              type="file"
              accept="image/*"
              multiple
              onChange={handleCoverUpload}
              style={{ display: "none" }}
            />

            <div className="flex gap-2">
              <button
                className="btn btn-primary"
                onClick={() => coverInputRef.current?.click()}
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "6px",
                }}
              >
                <Upload size={16} /> 사진 업로드
              </button>
              {coverPhoto && (
                <button
                  className="btn btn-danger"
                  onClick={removeCoverImage}
                  style={{ display: "flex", alignItems: "center", gap: "6px" }}
                >
                  <Trash2 size={16} /> 삭제
                </button>
              )}
            </div>
            <p
              style={{
                fontSize: "12px",
                color: "var(--gray-500)",
                marginTop: "10px",
              }}
            >
              JPG, PNG · 용량 제한 없음 · 여러 장 선택 가능
            </p>
          </div>

          {/* Gallery */}
          <div className="card" style={{ padding: "28px" }}>
            <h3
              style={{
                fontSize: "18px",
                marginBottom: "20px",
                borderBottom: "1px solid var(--gray-200)",
                paddingBottom: "12px",
              }}
            >
              갤러리 사진 ({galleryPhotos.length}장)
            </h3>

            {galleryPhotos.length > 0 ? (
              <>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    marginBottom: "14px",
                    flexWrap: "wrap",
                  }}
                >
                  <div
                    style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}
                  >
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={deleteSelectedGalleryImages}
                      disabled={selectedGallery.size === 0}
                      style={{ padding: "8px 12px" }}
                    >
                      <Trash2 size={14} /> 선택 삭제
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={clearGallerySelection}
                      disabled={selectedGallery.size === 0}
                      style={{ padding: "8px 12px" }}
                    >
                      선택 해제
                    </button>
                  </div>
                  <div
                    style={{
                      fontSize: "13px",
                      color: "var(--gray-600)",
                      minWidth: "120px",
                    }}
                  >
                    {selectedGallery.size}개 선택됨
                  </div>
                </div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr 1fr",
                    gap: "10px",
                    marginBottom: "16px",
                  }}
                >
                  {galleryPhotos.map((photo, i) => (
                    <div
                      key={photo.id || i}
                      style={{
                        position: "relative",
                        height: "90px",
                        borderRadius: "var(--border-radius-sm)",
                        overflow: "hidden",
                        cursor: "pointer",
                      }}
                      onClick={() => toggleGallerySelection(i)}
                    >
                      <img
                        src={photo.image_url}
                        alt={`Gallery ${i + 1}`}
                        style={{
                          width: "100%",
                          height: "100%",
                          objectFit: "cover",
                          opacity: selectedGallery.has(i) ? 0.7 : 1,
                        }}
                      />
                      <div
                        style={{
                          position: "absolute",
                          top: "6px",
                          left: "6px",
                          width: "20px",
                          height: "20px",
                          borderRadius: "4px",
                          backgroundColor: "rgba(255,255,255,0.9)",
                          border: selectedGallery.has(i)
                            ? "2px solid var(--primary)"
                            : "2px solid rgba(0,0,0,0.2)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        {selectedGallery.has(i) ? (
                          <span
                            style={{
                              width: "12px",
                              height: "12px",
                              borderRadius: "2px",
                              backgroundColor: "var(--primary)",
                            }}
                          />
                        ) : null}
                      </div>
                      <button
                        onClick={(event) => {
                          event.stopPropagation();
                          removeGalleryImage(photo.id);
                        }}
                        style={{
                          position: "absolute",
                          top: "4px",
                          right: "4px",
                          backgroundColor: "rgba(231, 111, 81, 0.9)",
                          color: "#fff",
                          borderRadius: "50%",
                          width: "24px",
                          height: "24px",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          border: "none",
                          cursor: "pointer",
                          zIndex: 2,
                        }}
                      >
                        <X size={12} />
                      </button>
                      <div
                        style={{
                          position: "absolute",
                          bottom: "0",
                          left: "0",
                          right: "0",
                          display: "flex",
                          gap: "4px",
                          padding: "5px",
                          background:
                            "linear-gradient(to top, rgba(0,0,0,0.65), rgba(0,0,0,0))",
                          justifyContent: "space-between",
                          zIndex: 2,
                        }}
                      >
                        <div style={{ display: "flex", gap: "4px" }}>
                          <button
                            type="button"
                            title="왼쪽으로 이동"
                            disabled={i === 0}
                            onClick={(event) => {
                              event.stopPropagation();
                              moveGalleryPhoto(i, -1);
                            }}
                            style={{
                              backgroundColor: "rgba(255,255,255,0.85)",
                              border: "none",
                              borderRadius: "6px",
                              width: "22px",
                              height: "22px",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              cursor: i === 0 ? "not-allowed" : "pointer",
                              opacity: i === 0 ? 0.4 : 1,
                            }}
                          >
                            <ArrowUp size={12} />
                          </button>
                          <button
                            type="button"
                            title="오른쪽으로 이동"
                            disabled={i === galleryPhotos.length - 1}
                            onClick={(event) => {
                              event.stopPropagation();
                              moveGalleryPhoto(i, 1);
                            }}
                            style={{
                              backgroundColor: "rgba(255,255,255,0.85)",
                              border: "none",
                              borderRadius: "6px",
                              width: "22px",
                              height: "22px",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              cursor:
                                i === galleryPhotos.length - 1
                                  ? "not-allowed"
                                  : "pointer",
                              opacity:
                                i === galleryPhotos.length - 1 ? 0.4 : 1,
                            }}
                          >
                            <ArrowDown size={12} />
                          </button>
                        </div>
                        <button
                          type="button"
                          title="이 사진을 대표 사진으로 지정"
                          onClick={(event) => {
                            event.stopPropagation();
                            makeGalleryCover(photo.id);
                          }}
                          style={{
                            backgroundColor: "rgba(255,255,255,0.9)",
                            border: "none",
                            borderRadius: "6px",
                            padding: "2px 8px",
                            fontSize: "11px",
                            fontWeight: "600",
                            color: "var(--secondary)",
                            display: "flex",
                            alignItems: "center",
                            gap: "3px",
                            cursor: "pointer",
                          }}
                        >
                          <Image size={11} /> 대표
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <p
                style={{
                  fontSize: "13px",
                  color: "var(--gray-500)",
                  marginBottom: "16px",
                  textAlign: "center",
                  padding: "20px",
                  backgroundColor: "var(--gray-100)",
                  borderRadius: "var(--border-radius-sm)",
                }}
              >
                갤러리 사진이 없습니다. 대표 사진이 갤러리에 표시됩니다.
              </p>
            )}

            <input
              ref={galleryInputRef}
              type="file"
              accept="image/*"
              multiple
              onChange={handleGalleryUpload}
              style={{ display: "none" }}
            />
            <button
              className="btn btn-secondary"
              onClick={() => galleryInputRef.current?.click()}
              style={{
                width: "100%",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "6px",
              }}
            >
              <Upload size={16} /> 갤러리 사진 추가 (여러 장)
            </button>
          </div>

          {/* Contact Settings */}
          <div className="card" style={{ padding: "28px" }}>
            <h3
              style={{
                fontSize: "18px",
                marginBottom: "20px",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                borderBottom: "1px solid var(--gray-200)",
                paddingBottom: "12px",
              }}
            >
              <Mail size={18} style={{ color: "var(--secondary)" }} /> 연락처
              설정
            </h3>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label>문의 이메일 (푸터에 표시)</label>
              <input
                type="email"
                className="form-control"
                value={contactDraft}
                onChange={(e) => setContactDraft(e.target.value)}
              />
            </div>
          </div>

          {/* Save Button */}
          <button
            className="btn btn-primary"
            onClick={handleSaveAll}
            disabled={saving}
            style={{
              width: "100%",
              padding: "16px",
              fontSize: "16px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "8px",
              opacity: saving ? 0.7 : 1,
            }}
          >
            <Save size={18} /> {saving ? "저장 중..." : "변경사항 저장"}
          </button>
        </div>
      </div>
    </div>
  );
}
