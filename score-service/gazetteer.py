"""
Mumbai localities with approximate centroids (about 0.5 km), used to place a news event on the map.

Generated from backend/src/config/mumbaiGazetteer.js, so Node and Python agree on places.
"""

import re

LOCALITIES = [
    ("Colaba", 18.9067, 72.8147, ["Cuffe Parade"]),
    ("Nariman Point", 18.9256, 72.8242, []),
    ("Churchgate", 18.9322, 72.8264, []),
    ("Fort", 18.9322, 72.8353, ["Kala Ghoda"]),
    ("CSMT", 18.9402, 72.8356, ["CST","Chhatrapati Shivaji Terminus","Chhatrapati Shivaji Maharaj Terminus","VT"]),
    ("Gateway of India", 18.922, 72.8347, ["Apollo Bunder"]),
    ("Marine Lines", 18.944, 72.823, ["Marine Drive"]),
    ("Grant Road", 18.9643, 72.8153, []),
    ("Girgaon", 18.9547, 72.8138, ["Girgaum","Charni Road"]),
    ("Malabar Hill", 18.9548, 72.7985, ["Walkeshwar"]),
    ("Mumbai Central", 18.9696, 72.8196, ["Tardeo"]),
    ("Byculla", 18.978, 72.833, []),
    ("Mazgaon", 18.965, 72.844, ["Mazagaon"]),
    ("Lalbaug", 18.9845, 72.8335, ["Lalbagh"]),
    ("Parel", 18.998, 72.837, []),
    ("Lower Parel", 18.993, 72.83, ["Elphinstone","Prabhadevi"]),
    ("Worli", 19.0176, 72.818, []),
    ("Dadar", 19.0178, 72.8478, ["Shivaji Park"]),
    ("Matunga", 19.027, 72.857, []),
    ("Wadala", 19.017, 72.856, []),
    ("Mahim", 19.041, 72.84, []),
    ("Dharavi", 19.043, 72.8553, []),
    ("Sion", 19.039, 72.8619, []),
    ("Bandra", 19.0596, 72.8295, ["Bandra West","Bandra East"]),
    ("BKC", 19.0674, 72.869, ["Bandra Kurla Complex"]),
    ("Kurla", 19.0726, 72.8845, []),
    ("Chembur", 19.0522, 72.9005, []),
    ("Santacruz", 19.081, 72.841, ["Santa Cruz"]),
    ("Vile Parle", 19.1, 72.844, ["Vileparle"]),
    ("Juhu", 19.1075, 72.8263, []),
    ("Ghatkopar", 19.086, 72.908, []),
    ("Andheri", 19.1197, 72.8464, ["Andheri East","Andheri West"]),
    ("Powai", 19.1176, 72.906, []),
    ("Vikhroli", 19.11, 72.927, []),
    ("Versova", 19.131, 72.818, []),
    ("Jogeshwari", 19.136, 72.849, []),
    ("Goregaon", 19.1663, 72.8526, []),
    ("Bhandup", 19.144, 72.937, []),
    ("Malad", 19.1874, 72.8484, ["Malvani"]),
    ("Mulund", 19.1726, 72.9425, []),
    ("Kandivali", 19.2037, 72.8526, ["Kandivli"]),
    ("Borivali", 19.2307, 72.8567, ["Borivli"]),
    ("Dahisar", 19.25, 72.859, []),
]

# short or common-word aliases must match with exact capitalisation
_CASE_SENSITIVE = {"Fort", "VT", "CST", "BKC"}

_ENTRIES = sorted(
    (
        (alias, (name, lat, lng), re.compile(
            r"(?<![A-Za-z])" + r"\s+".join(map(re.escape, alias.split())) + r"(?![A-Za-z])",
            0 if alias in _CASE_SENSITIVE else re.IGNORECASE,
        ))
        for name, lat, lng, aliases in LOCALITIES
        for alias in [name, *aliases]
    ),
    key=lambda e: -len(e[0]),  # "Lower Parel" is claimed before "Parel"
)


def find_places(text: str) -> list:
    """Returns (name, lat, lng) for each locality named in the text, in order of appearance."""
    taken, found = [], {}
    for _alias, place, pattern in _ENTRIES:
        for match in pattern.finditer(text):
            start, end = match.span()
            if any(start < e and end > s for s, e in taken):
                continue
            taken.append((start, end))
            if place not in found or start < found[place]:
                found[place] = start
    return sorted(found, key=found.get)
