//! Date parsing shared by chat import, the model catalog and add-ons. The engine has no date
//! library.

/// Epoch milliseconds for `YYYY-MM-DD`, or for an RFC 3339 date-time that carries its UTC offset
/// (`Z` or `±HH:MM`). Uses Howard Hinnant's days_from_civil; the engine has no date library.
pub fn epoch_ms(value: &str) -> Option<i64> {
    let (date, time) = value.split_once('T').unwrap_or((value, ""));
    let mut parts = date.splitn(3, '-').map(str::parse::<i64>);
    let (year, month, day) = (
        parts.next()?.ok()?,
        parts.next()?.ok()?,
        parts.next()?.ok()?,
    );
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let shifted = if month <= 2 { year - 1 } else { year };
    let era = shifted.div_euclid(400);
    let year_of_era = shifted - era * 400;
    let day_of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let days = era * 146_097 + year_of_era * 365 + year_of_era / 4 - year_of_era / 100
        + day_of_year
        - 719_468;
    if time.is_empty() {
        return Some(days * 86_400_000);
    }
    let (clock, offset) = match time.strip_suffix('Z') {
        Some(clock) => (clock, 0),
        None => {
            let (clock, zone) = time.split_at(time.rfind(['+', '-'])?);
            let (hours, minutes) = zone[1..].split_once(':')?;
            let minutes = hours.parse::<i64>().ok()? * 60 + minutes.parse::<i64>().ok()?;
            (
                clock,
                if zone.starts_with('-') {
                    -minutes
                } else {
                    minutes
                },
            )
        }
    };
    let mut clock = clock.split(':');
    let hour = clock.next()?.parse::<i64>().ok()?;
    let minute = clock.next()?.parse::<i64>().ok()?;
    let second = clock
        .next()
        .map_or(Some(0.0), |value| value.parse::<f64>().ok())? as i64;
    if hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    Some(((days * 86_400) + hour * 3600 + minute * 60 + second - offset * 60) * 1000)
}

#[cfg(test)]
mod tests {
    use super::epoch_ms;

    #[test]
    fn dates_need_an_offset_and_convert_to_utc() {
        assert_eq!(epoch_ms("2026-09-10"), Some(1_788_998_400_000));
        assert_eq!(
            epoch_ms("2026-11-02T09:00:00-05:00"),
            Some(1_793_628_000_000)
        );
        assert_eq!(epoch_ms("2026-11-02T14:30:00Z"), Some(1_793_629_800_000));
        // A local time without an offset is ambiguous; callers reject it.
        assert_eq!(epoch_ms("2026-11-02T09:00:00"), None);
        assert_eq!(epoch_ms("2026-13-02"), None);
    }
}
