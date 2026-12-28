# -*- coding: utf-8 -*-
"""生成中文示例 PDF 答辩材料（需要 reportlab 与 Windows 微软雅黑字体）。"""
import os
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "samples", "experiment-results.pdf")
FONT_PATH = "C:/Windows/Fonts/msyh.ttc"

pdfmetrics.registerFont(TTFont("YaHei", FONT_PATH, subfontIndex=0))
c = canvas.Canvas(OUT, pagesize=A4)
c.setTitle("毕业设计实验结果（示例材料）")
y = 790
c.setFont("YaHei", 16)
c.drawString(50, y, "实验结果与对比分析（示例材料）")
y -= 34
c.setFont("YaHei", 11.5)

lines = [
    "数据集：自收集 30 份毕业设计答辩材料，其中 PPTX 10 份、DOCX 10 份、PDF 10 份。",
    "格式解析成功率：PPTX 100%（10/10），DOCX 100%（10/10），PDF 96.7%（29/30）。",
    "失败样例：1 份为纯图片扫描版 PDF，需先做 OCR 文字识别才能解析。",
    "流式响应延迟：平均首字响应 0.8 秒，P95 为 1.4 秒。",
    "溯源准确率：92% 的生成结论可回溯到具体文件与页码。",
    "基线对比：不使用片段检索时溯源准确率仅 64%，幻觉回答明显增多。",
    "消融实验：去掉页码级检索模块后，有依据的回答比例下降 28 个百分点。",
    "结论：文档页码级检索配合严格的答辩提示词，能显著提升回答的事实可靠性。",
    "不足与改进：下一步计划接入多模态模型识别 PPT 中的图表与公式，并补充语音模拟答辩。",
]
for line in lines:
    c.drawString(50, y, line)
    y -= 26

c.showPage()
c.save()
print("已生成：", OUT)
