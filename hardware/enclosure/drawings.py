#!/usr/bin/env python3
"""Millimetre SVG drawings for the measured 39 x 18.5 x 9 mm default variant."""
from pathlib import Path
from html import escape

HERE = Path(__file__).resolve().parent


def svg(w, h, body):
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="{w}mm" height="{h}mm" viewBox="0 0 {w} {h}">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="3" markerHeight="3" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#263747"/></marker></defs>
<style>text{{font-family:Arial,sans-serif;fill:#172b3a;font-size:3px}}.thin{{fill:none;stroke:#283d4d;stroke-width:.25}}.dim{{fill:none;stroke:#627d8c;stroke-width:.2;marker-start:url(#arrow);marker-end:url(#arrow)}}.ghost{{fill:#d9e7e6;fill-opacity:.5;stroke:#33897d;stroke-width:.25;stroke-dasharray:1.3 1}}</style>
<rect width="100%" height="100%" fill="white"/>{body}</svg>'''


def text(x, y, value, size=3, anchor="start"):
    return f'<text x="{x}" y="{y}" style="font-size:{size}px" text-anchor="{anchor}">{escape(value)}</text>'


def rect(x, y, w, h, cls="thin", r=0):
    return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" class="{cls}"/>'


def circle(x, y, r, cls="thin"):
    return f'<circle cx="{x}" cy="{y}" r="{r}" class="{cls}"/>'


def line(x1, y1, x2, y2, cls="thin"):
    return f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" class="{cls}"/>'


def dimension(x1, y1, x2, y2, value):
    if x1 == x2:
        cx,cy=x1-1,(y1+y2)/2
        return line(x1,y1,x2,y2,"dim") + f'<text x="{cx}" y="{cy}" text-anchor="middle" transform="rotate(-90 {cx} {cy})">{escape(value)}</text>'
    return line(x1,y1,x2,y2,"dim") + text((x1+x2)/2,(y1+y2)/2-1,value,3,"middle")


def main():
    body = text(10,10,"FPV C5 + C3 · корпус под сборку 39 × 18,5 × 9 мм",4)
    body += text(10,16,"Все размеры в мм. Габаритный чертёж базового варианта, не схема расположения компонентов.",2.8)
    body += text(22,25,"Вид сверху / габарит крышки") + rect(22,30,52,32,r=3)
    body += rect(28.5,36.75,39,18.5,"ghost",.6) + text(48,47,"39 × 18,5",3,"middle")
    for x in [25.5,70.5]:
        for y in [33.5,58.5]:
            body += circle(x,y,1.15) + circle(x,y,2.1)
    body += rect(28,62,24,2,r=0.4) + text(40,68,"панель SMA",2.8,"middle")
    body += dimension(22,76,74,76,"52") + dimension(15,30,15,62,"32")
    body += text(110,25,"Сторона SMA") + rect(111,47,52,18,r=2)
    body += line(111,49,163,49) + rect(117,49,24,14,r=2) + circle(129,56,3.3)
    body += circle(120,56,1.15)+circle(138,56,1.15)
    body += dimension(111,76,163,76,"52") + dimension(172,47,172,65,"18")
    body += text(129,42,"Ø 6,6 · уточнить по пигтейлу",2.8,"middle")
    body += text(25,91,"Торец USB") + rect(30,100,32,18,r=2)
    body += rect(38,103.8,16,12,r=.8) + line(30,102,62,102)
    body += dimension(30,126,62,126,"32") + dimension(38,132,54,132,"USB 16")
    body += text(95,97,"Стенки / дно / крышка: 2 мм")
    body += text(95,104,"Крышка: 4 × M2; шаг отверстий 45 × 25 мм")
    body += text(95,111,"Зазор габарита: 0,7 мм на сторону")
    body += text(95,118,"С панелью: 52 × 34 × 18 мм, без SMA")
    body += text(95,125,"Под u.FL сверху зарезервировано 2,5 мм")
    body += text(10,142,"Сначала fit_gauge.stl. После изменения параметров SCAD этот чертёж требует обновления.",2.7)
    (HERE/"dimensions.svg").write_text(svg(210,148,body),encoding="utf-8")

    body = text(5,7,"FPV · облицовка RF-кожуха · A4 · печать 100%",3.7)
    body += text(5,11,"Медная фольга. Сплошная — рез; пунктир — загиб 2 мм. Передняя сторона открыта.",2.7)
    for row in range(2):
        y = 15 + row*94
        for x,w,label in [(5,116,"Длинная стенка 112 × 83,6"),(127,76,"Короткая стенка 72 × 83,6")]:
            body += rect(x,y,w,85.6)
            body += f'<g stroke="#9c7555" stroke-width=".2" stroke-dasharray="1 1">'
            body += f'<line x1="{x+2}" y1="{y}" x2="{x+2}" y2="{y+85.6}"/>'
            body += f'<line x1="{x+w-2}" y1="{y}" x2="{x+w-2}" y2="{y+85.6}"/>'
            body += f'<line x1="{x}" y1="{y+83.6}" x2="{x+w}" y2="{y+83.6}"/></g>'
            body += text(x+w/2,y+12,label,2.7,"middle")
            body += text(x+w/2,y+18,"плюс припуски",2.5,"middle")
    x,y=5,209
    body += rect(x,y,112,72) + circle(x+56,y+36,9)
    for dx in [-44,44]:
        for dy in [-26,26]: body += circle(x+56+dx,y+36+dy,4)
    body += circle(x+106,y+8,1.75) + text(x+56,y+15,"Задник 112 × 72",3,"middle")
    body += text(125,220,"Экран — опытный.")
    body += text(125,226,"Соединить стыки фольги.")
    body += text(125,232,"Не замыкать SMA.")
    body += text(125,238,"Не оборачивать C3.")
    body += line(130,260,180,260) + line(130,258,130,262)+line(180,258,180,262)
    body += text(155,266,"Проверочный отрезок: 50 мм",2.6,"middle")
    body += text(5,290,"Шаблон для rf_gap=15, rf_h=86; при изменении геометрии перепроверьте размеры.",2.7)
    (HERE/"foil-template-a4.svg").write_text(svg(210,297,body),encoding="utf-8")
    print("Wrote dimensions.svg and foil-template-a4.svg")


if __name__ == "__main__":
    main()
