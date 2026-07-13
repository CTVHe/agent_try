#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# 简易计算器 - 支持加减乘除

def add(a, b):
    """加法"""
    return a + b

def subtract(a, b):
    """减法"""
    return a - b

def multiply(a, b):
    """乘法"""
    return a * b

def divide(a, b):
    """除法"""
    if b == 0:
        return "错误：除数不能为零"
    return a / b

def main():
    print("=" * 30)
    print("      简易计算器")
    print("=" * 30)
    print("支持运算: +  -  *  /")
    print("输入 q 退出")
    print("=" * 30)
    
    while True:
        expr = input("
请输入表达式 (如 1+2): ")
        if expr.lower() == "q":
            print("
再见！")
            break
        try:
            result = eval(expr)
            print(f"结果: {result}")
        except Exception as e:
            print(f"错误: {e}")

if __name__ == "__main__":
    main()